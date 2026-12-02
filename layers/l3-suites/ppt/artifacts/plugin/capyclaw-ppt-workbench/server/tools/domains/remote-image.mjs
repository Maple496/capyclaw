/**
 * 远程图片抓取：浏览器头 + 分级错误 + 主机熔断 + 候选预检。
 *
 * 2026-11-02 事故复盘（用户侧现象：一直报"远程图片下载/校验失败"）：
 *   1. 请求不带 User-Agent，图床把裸 Node 请求当爬虫直接 403；
 *   2. 10s 硬超时覆盖了整个响应体，3.6MB 的原图在并发下必然中断；
 *   3. 403 / 超时 / 超大 都吐同一句"请改用可访问的图片 URL"，
 *      模型读不出"这个域名没救"，于是换一个 URL 再撞一次。
 *
 * 所以判定逻辑收在这里：每个失败都带 code 和 permanent 标记，调用方
 * 据此告诉模型下一步该做什么；同一主机确认不可用后 10 分钟内短路，
 * 不再重复付超时的代价。
 */
import { imageMime, imageSize } from './image.mjs'

export const IMAGE_MAX_BYTES = 6 * 1024 * 1024

export const IMAGE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const DEFAULT_TIMEOUT_MS = 25000
const DEFAULT_PROBE_TIMEOUT_MS = 4500
const DEFAULT_RETRIES = 1
const HOST_BLOCK_TTL_MS = 10 * 60 * 1000
const RETRY_BACKOFF_MS = 400
/* 同一主机连续多少个"永久失败"才整体熔断。
 * 单条 403 可能只是某张图防盗链，一刀切会误伤同一 CDN 上的好图；
 * 连续两条都废，才说明这个域名对本机不是可用来源。 */
const HOST_BLOCK_THRESHOLD = 2

/** host -> { until, code, reason } */
const blockedHosts = new Map()
/** host -> 连续永久失败次数（成功一次清零） */
const hostFailures = new Map()

export class ImageFetchError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'ImageFetchError'
    this.code = code
    this.host = options.host || ''
    this.status = options.status || 0
    this.permanent = options.permanent === true
    this.retryable = options.retryable === true
  }
}

export function hostOf(url) {
  try { return new URL(String(url)).hostname.toLowerCase() } catch { return '' }
}

export function blockedHost(host) {
  const entry = blockedHosts.get(host)
  if (!entry) return null
  if (entry.until <= Date.now()) { blockedHosts.delete(host); return null }
  return entry
}

export function blockHost(host, code, reason) {
  if (!host) return
  blockedHosts.set(host, { until: Date.now() + HOST_BLOCK_TTL_MS, code, reason })
}

/** 记一次永久失败；达到阈值才真正熔断整个主机。 */
export function noteHostFailure(host, code, reason) {
  if (!host) return false
  const count = (hostFailures.get(host) || 0) + 1
  hostFailures.set(host, count)
  if (count < HOST_BLOCK_THRESHOLD) return false
  blockHost(host, code, reason)
  return true
}

export function noteHostSuccess(host) {
  if (host) hostFailures.delete(host)
}

/** 测试用：清空熔断表。 */
export function clearBlockedHosts() {
  blockedHosts.clear()
  hostFailures.clear()
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Node 的 OpenSSL 会拒绝某些站点的证书/公钥（实测 www.sz.gov.cn → ERR_SSL_BAD_ECPOINT），
 *  而系统 curl（Windows 走 Schannel）能正常取到。这类失败换 curl 再试一次，
 *  不要直接把「这张图取不到」甩给用户——它其实是能取到的。 */
export function isTlsFailure(error) {
  const text = `${error?.message || ''} ${error?.cause?.code || ''} ${error?.cause?.message || ''}`
  return /ERR_SSL|EPROTO|certificate|SSL routines|TLS|ECPOINT|UNABLE_TO_VERIFY/i.test(text)
}

/** 用系统 curl 取一次（不占用 Node 的 TLS 栈）。stdio 全 ignore：管道在沙箱里会被拒。
 *  进程执行端口由宿主注入（ctx.os.exec.spawn）；缺端口不裸 spawn，给明确的 INTERNAL 错误。 */
async function fetchViaCurl(url, { timeoutMs, maxBytes, host, spawn }) {
  if (typeof spawn !== 'function') {
    throw new ImageFetchError('INTERNAL', 'TLS 兜底下载需要进程执行端口（ctx.os.exec.spawn）：宿主未提供 os.exec', {
      host, permanent: true,
    })
  }
  const { mkdtempSync, readFileSync, statSync, rmSync } = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ppt-curl-'))
  const body = path.join(dir, 'body')
  const headers = path.join(dir, 'headers')
  const bin = process.platform === 'win32' ? 'curl.exe' : 'curl'
  const args = [
    '--fail', '--location', '--silent', '--show-error',
    '--max-time', String(Math.max(1, Math.round(timeoutMs / 1000))),
    '--max-filesize', String(maxBytes),
    '-A', IMAGE_UA,
    '-H', 'accept: image/png,image/jpeg,image/webp,image/gif,image/*;q=0.8,*/*;q=0.5',
    '-H', 'accept-language: zh-CN,zh;q=0.9,en;q=0.8',
    '-H', 'referer: https://www.bing.com/',
    '-D', headers, '-o', body, url,
  ]
  const ok = await new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: 'ignore', windowsHide: true })
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } resolve(false) }, timeoutMs + 5000)
    child.on('error', () => { clearTimeout(timer); resolve(false) })
    child.on('exit', (code) => { clearTimeout(timer); resolve(code === 0) })
  })
  try {
    if (!ok) {
      throw new ImageFetchError('NETWORK', `用 curl 也取不到（Node 侧是 TLS 被拒，curl 侧失败）`, { host, retryable: true })
    }
    const size = statSync(body).size
    if (!size) throw new ImageFetchError('NOT_IMAGE', 'curl 取回空文件', { host, permanent: true })
    if (size > maxBytes) {
      throw new ImageFetchError('TOO_LARGE', `图片 ${(size / 1024 / 1024).toFixed(1)}MB 超过上限`, { host, permanent: true })
    }
    const head = readFileSync(headers, 'utf8')
    const typeMatch = /^content-type:\s*([^\r\n]+)/im.exec(head)
    const type = typeMatch ? typeMatch[1].trim().toLowerCase() : ''
    if (type && !type.startsWith('image/') && !type.startsWith('application/octet-stream')) {
      throw new ImageFetchError('NOT_IMAGE', `返回的不是图片（content-type=${type}）`, { host, permanent: true })
    }
    noteHostSuccess(host)
    return { buf: readFileSync(body), contentType: type || 'image/jpeg', host }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

function isTimeout(error) {
  const name = String(error?.name || '')
  return name === 'TimeoutError' || name === 'AbortError'
}

function networkError(error, host, timeoutMs) {
  if (isTimeout(error)) {
    return new ImageFetchError('TIMEOUT', `下载超时（${Math.round(timeoutMs / 1000)}s 内没有收完）`, {
      host, retryable: true,
    })
  }
  return new ImageFetchError('NETWORK', `网络错误：${error?.message || error}`, { host, retryable: true })
}

function httpError(status, host) {
  if (status === 401 || status === 403 || status === 451) {
    noteHostFailure(host, 'HTTP_' + status, '拒绝直连（防盗链/爬虫拦截）')
    return new ImageFetchError('HTTP_' + status, `HTTP ${status}：该站拒绝程序直连（防盗链）`, {
      host, status, permanent: true,
    })
  }
  if (status === 404 || status === 410) {
    return new ImageFetchError('HTTP_' + status, `HTTP ${status}：链接已失效`, { host, status, permanent: true })
  }
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return new ImageFetchError('HTTP_' + status, `HTTP ${status}：对方暂时不可用`, { host, status, retryable: true })
  }
  return new ImageFetchError('HTTP_' + status, `HTTP ${status}`, { host, status, permanent: true })
}

/* 别在 Accept 里主动要 avif：有些 CDN（Microsoft 的 /is/image 就是）会按 Accept 转码，
 * 结果回 AVIF，而我们只认 PNG/JPEG/GIF/WebP，图片就被自己判成「不是图片」。
 * 优先要能直接嵌入 PPTX 的格式。 */
const FETCH_HEADERS = {
  'user-agent': IMAGE_UA,
  accept: 'image/png,image/jpeg,image/webp,image/gif,image/*;q=0.8,*/*;q=0.5',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
  referer: 'https://www.bing.com/',
}

async function cancelBody(res) {
  try { await res.body?.cancel() } catch { /* 已关闭 */ }
}

/** 预检只读文件头：PNG/GIF/WebP 的尺寸在头几十字节，JPEG 的 SOF 也远在 128KB 以内。 */
const PROBE_HEAD_BYTES = 128 * 1024

/** 响应头里声明的总大小（优先 content-range 的 total）。 */
function declaredSize(res) {
  let size = Number(res.headers.get('content-length') || 0)
  const range = String(res.headers.get('content-range') || '')
  const total = Number(range.split('/').pop())
  if (Number.isFinite(total) && total > 0) size = total
  return Number.isFinite(size) && size > 0 ? size : 0
}

/** 读够 limit 字节就停并断开连接。 */
async function readHead(res, limit) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const all = Buffer.from(await res.arrayBuffer())
    return all.length > limit ? all.subarray(0, limit) : all
  }
  const reader = res.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (size < limit) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(Buffer.from(value))
      size += value.byteLength
    }
  } finally {
    try { await reader.cancel() } catch { /* 已断开 */ }
  }
  return Buffer.concat(chunks).subarray(0, limit)
}

/* 图库预览站：返回的是带水印的缩略图/预览图，不是能用的配图。
 * Bing 中文图片搜索对「深圳城市」这类词会把它们排在最前面——实测一场插图任务
 * 6 条候选全部来自这里（nipic/699pic/alamy/dreamstime/tripadvisor），
 * 而当时预检只看「能不能下载」，全部标成了 verified。 */
export const STOCK_PREVIEW_HOSTS = [
  'nipic.com', '699pic.com', '58pic.com', '16pic.com', '90sheji.com', 'ooopic.com',
  'tukuchina.cn', 'veer.com', '51miz.com', 'huitu.com',
  '588ku.com', '51yuansu.com', 'tupian114.com', 'vjshi.com', 'aigei.com',
  'alamy.com', 'alamyimages.fr', 'dreamstime.com', 'shutterstock.com',
  'gettyimages.com', 'istockphoto.com', 'stock.adobe.com', 'depositphotos.com',
  'bigstockphoto.com', 'canstockphoto.com', 'agefotostock.com', 'photodune.net',
  /* freepik 的公开 CDN 图（img.freepik.com/...）即使免费档也带水印，直接图源不可用；
     2026-11-12 实测封面用了 premium-photo 那张，满屏 "Magnific" 水印却仍被标 verified。 */
  'freepik.com',
  /* vecteezy 的 public 预览（previews/…/large_2x/…、non_2x/…）整张铺满 "Vecteezy" 水印格子；
     2026-11-12 一场 demo 插的 4 张全是它，全部带水印。只有 basename 带 -free-photo 的免费素材是干净的。 */
  'vecteezy.com',
]

/** 是不是图库预览站的图（按域名 / 水印路径 / 缩略图文件名识别）。 */
export function isStockPreview(url) {
  let u
  try { u = new URL(String(url)) } catch { return false }
  const host = u.hostname.toLowerCase()
  const pathname = u.pathname.toLowerCase()
  const base = pathname.split('/').pop() || ''
  /* 水印参数也算：CSDN 的图床会带 ?x-oss-process=image/watermark,…，下载下来角上有水印。 */
  if (/watermark|shuiyin/.test(pathname + u.search.toLowerCase())) return true
  /* vecteezy 的免费素材（…-free-photo.jpg）实测无水印，是唯一能用的那类，别一刀切掉。 */
  const vecteezyFree = (host === 'vecteezy.com' || host.endsWith('.vecteezy.com'))
    && /-free-photo(?:[-_.]|$)/.test(base)
  if (!vecteezyFree && STOCK_PREVIEW_HOSTS.some((suffix) => host === suffix || host.endsWith('.' + suffix))) return true
  /* 路径段本身就说明是缩略：/system/resources/thumbnails/…、/thumbs/…。
     2026-11-12 实测这类地址（vecteezy 的视频帧 800×450）能下载、宽度也够，但拿来当配图是糊的/不是照片。 */
  if (/(?:^|\/)(?:thumbnails?|thumbs?)(?:\/|$)/.test(pathname)) return true
  if (/thumb|thumbnail/.test(base)) return true
  if (/(?:^|[-_])(?:preview|small|mini)(?:[-_.]|$)/.test(base)) return true
  /* 视频截帧：xxx-video.jpg（结尾形态）。能下载、尺寸正常，但它是视频缩略图，不是可用照片。
     只认结尾，避免把 video-wall.jpg 这类真实照片误杀。 */
  if (/[-_]video\.(?:jpe?g|png|webp|avif)$/.test(base)) return true
  return false
}

async function fetchBinary(url, { timeoutMs, maxBytes, spawn }) {
  const host = hostOf(url)
  let res
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
      headers: FETCH_HEADERS,
    })
  } catch (error) {
    /* TLS 被 Node 拒（典型：ERR_SSL_BAD_ECPOINT）时换系统 curl 再取一次；
     * 其它网络错误仍按原样抛，不动重试/熔断语义。 */
    if (isTlsFailure(error)) return fetchViaCurl(url, { timeoutMs, maxBytes, host, spawn })
    throw networkError(error, host, timeoutMs)
  }

  if (!res.ok) {
    await cancelBody(res)
    throw httpError(res.status, host)
  }

  const type = String(res.headers.get('content-type') || '').toLowerCase()
  if (type && !type.startsWith('image/') && !type.startsWith('application/octet-stream')) {
    await cancelBody(res)
    throw new ImageFetchError('NOT_IMAGE', `返回的不是图片（content-type=${type}）`, {
      host, status: res.status, permanent: true,
    })
  }

  const declared = Number(res.headers.get('content-length') || 0)
  if (declared > maxBytes) {
    await cancelBody(res)
    throw new ImageFetchError('TOO_LARGE', `图片 ${(declared / 1024 / 1024).toFixed(1)}MB 超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`, {
      host, status: res.status, permanent: true,
    })
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    let buf
    try { buf = Buffer.from(await res.arrayBuffer()) } catch (error) {
      throw networkError(error, host, timeoutMs)
    }
    if (buf.length > maxBytes) {
      throw new ImageFetchError('TOO_LARGE', `图片 ${(buf.length / 1024 / 1024).toFixed(1)}MB 超过上限`, {
        host, permanent: true,
      })
    }
    noteHostSuccess(host)
    return { buf, contentType: type, host }
  }

  const reader = res.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        try { await reader.cancel() } catch { /* 忽略 */ }
        throw new ImageFetchError('TOO_LARGE', `图片超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`, {
          host, permanent: true,
        })
      }
      chunks.push(Buffer.from(value))
    }
  } catch (error) {
    if (error instanceof ImageFetchError) throw error
    throw networkError(error, host, timeoutMs)
  }
  noteHostSuccess(host)
  return { buf: Buffer.concat(chunks), contentType: type, host }
}

/**
 * 下载远程图片为 Buffer。
 * @returns {Promise<{buf: Buffer, contentType: string, host: string}>}
 */
export async function downloadImage(url, options = {}) {
  const host = hostOf(url)
  const blocked = blockedHost(host)
  if (blocked) {
    throw new ImageFetchError('HOST_BLOCKED', `${host} 近期已确认不可用（${blocked.reason}），本次直接跳过`, {
      host, permanent: true,
    })
  }
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS)
  const maxBytes = Number(options.maxBytes) || IMAGE_MAX_BYTES
  const retries = options.retries == null ? DEFAULT_RETRIES : Math.max(0, Number(options.retries) || 0)
  /* 只有在 Node TLS 被拒、需要换系统 curl 时才会用到；端口缺席由 fetchViaCurl 报 INTERNAL。 */
  const spawn = options.spawn

  let last = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fetchBinary(url, { timeoutMs, maxBytes, spawn })
    } catch (error) {
      last = error
      const retryable = error instanceof ImageFetchError && error.retryable
      if (!retryable || attempt === retries) break
      await sleep(RETRY_BACKOFF_MS * (attempt + 1))
    }
  }
  throw last
}

/**
 * 预检候选图：读响应头 + 头部字节，判定「能下载、是图片、真实尺寸多大」。
 * 只取前 128KB 就断开——尺寸信息在文件头，不需要为预检付整张图的流量。
 * @returns {Promise<{ok: true, size: number, bytes: number, type: string, width: number, height: number}
 *   | {ok: false, code: string, reason: string, permanent: boolean}>}
 */
export async function probeImage(url, options = {}) {
  const host = hostOf(url)
  const blocked = blockedHost(host)
  if (blocked) return { ok: false, code: 'HOST_BLOCKED', reason: blocked.reason, permanent: true }
  /* 图库预览站是确定性的坏来源（带水印/缩略图），连请求都不用发。 */
  if (isStockPreview(url)) {
    return { ok: false, code: 'STOCK_PREVIEW', reason: '图库预览站（带水印的缩略图，不能当配图）', permanent: true }
  }

  const budget = Math.max(1000, Number(options.timeoutMs) || DEFAULT_PROBE_TIMEOUT_MS)
  const remaining = options.deadline ? Number(options.deadline) - Date.now() : budget
  if (remaining <= 0) return { ok: false, code: 'TIMEOUT', reason: '预检预算用尽', permanent: false }
  const timeoutMs = Math.min(budget, remaining)
  let res
  try {
    /* 用 Range 只要头部：尺寸能从字节里解出来，就不必下载整张图。
     * 少数站点无视 Range 回 200 全量，readHead 读满 128KB 就 cancel，代价仍然有限。 */
    res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
      headers: { ...FETCH_HEADERS, range: `bytes=0-${PROBE_HEAD_BYTES - 1}` },
    })
  } catch (error) {
    /* 预检超时不等于不可用：下载阶段给了更长预算，保留候选交给 ppt_image 判定。 */
    return { ok: false, code: isTimeout(error) ? 'TIMEOUT' : 'NETWORK', reason: error?.message || String(error), permanent: false }
  }

  if (!res.ok && res.status !== 206) {
    await cancelBody(res)
    const mapped = httpError(res.status, host)
    return { ok: false, code: mapped.code, reason: mapped.message, permanent: mapped.permanent }
  }

  const type = String(res.headers.get('content-type') || '').toLowerCase()
  const total = declaredSize(res)
  if (total > IMAGE_MAX_BYTES) {
    await cancelBody(res)
    return { ok: false, code: 'TOO_LARGE', reason: `${(total / 1024 / 1024).toFixed(1)}MB 超过上限`, permanent: true }
  }
  if (type && !type.startsWith('image/') && !type.startsWith('application/octet-stream')) {
    await cancelBody(res)
    return { ok: false, code: 'NOT_IMAGE', reason: `content-type=${type}`, permanent: true }
  }

  let head = Buffer.alloc(0)
  try { head = await readHead(res, PROBE_HEAD_BYTES) } catch { /* 头没读到不等于不可用 */ }
  const sniffed = head.length ? imageMime(head) : null
  if (!sniffed && /^text\/html/i.test(type)) {
    return { ok: false, code: 'NOT_IMAGE', reason: '返回的是网页而不是图片（多半被反爬拦了）', permanent: true }
  }
  const dims = sniffed ? imageSize(head) : null
  const width = dims ? dims[0] : 0
  const height = dims ? dims[1] : 0
  const bytes = total || head.length
  if (!sniffed && !bytes) {
    return { ok: false, code: 'NETWORK', reason: '没读到任何响应体', permanent: false }
  }
  return { ok: true, size: bytes, bytes, type: sniffed || type, width, height }
}

/** 把 ImageFetchError 翻译成模型能直接照着做的下一步。 */
export function describeImageFailure(error, url) {
  const code = error instanceof ImageFetchError ? error.code : 'UNKNOWN'
  const message = String(error?.message || error)
  const permanent = error instanceof ImageFetchError ? error.permanent : false
  const action = permanent
    ? '这是永久性失败，不要重试同一链接或同一域名：改用 ppt_images 换来源，或本地下载后用 path 传入'
    : '可以重试一次；仍失败就换来源（ppt_images）或改用本地 path'
  return `远程图片不可用[${code}]：${message}。${action}。url=${String(url).slice(0, 160)}`
}
