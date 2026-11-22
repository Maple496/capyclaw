/** 桥 HTTP 客户端（MCP 侧）：keep-alive 连接复用 + 指令推送/回执 + deck 摘要。 */
import nodeHttp from 'node:http'
import { textHolder, htmlOf } from '../core/text.js'
import { getTuning } from '../server/tuning.mjs'
import { BASE_PATH } from '../server/constants.mjs'
import { currentSession } from '../server/session-context.mjs'

/**
 * 桥地址**只由基建注入**（`PPT_BRIDGE_URL`，relay listen 成功后写入）。
 *
 * 这里刻意没有「兜底地址」：历史上写死过一个固定端口，后来那个端口变了，
 * 工具就「明明装着却连不上 / 连到上一个真实例」——业务代码一旦自己编一个端口，
 * 就和基建的动态分配打架。地址没注入就快速失败，报装配问题，
 * 不去猜端口（猜错了表现为 405 / ECONNREFUSED，比直接报错难查得多）。
 */
const injectedBase = () => String(process.env.PPT_BRIDGE_URL || '').trim().replace(/\/+$/, '')

/** 会话段：`/s/<会话id>`，由基建（service-host）在挂载前缀之后剥掉。 */
const SESSION_SEGMENT = /\/s\/[A-Za-z0-9][A-Za-z0-9._~-]{0,127}(?=\/|$)/

/* 「宿主不认会话段」的兼容开关（只针对旧基建）。两条铁律，都是事故换来的：
 * 1) 只有「必存在的端点」（主端点 / status）带会话段 404 才算证据。资源级 404
 *    （checkpoint 不存在、媒体不存在……）是正常业务错误，若能触发开关，一次普通
 *    404 就会让全进程所有工具永久丢掉会话寻址，写入回落「最近聚焦的窗口」——
 *    会话 A 的工具改到会话 B 的稿子（2026-11-17 真实事故）。
 * 2) 开关必须自愈：冷却期后自动带会话段重试；任何带会话段的 2xx 立即清除记录。
 *    永久开关会让一次瞬时 404（如启动竞态）污染整个进程。 */
let sessionSegmentsRejectedAt = 0
const SEGMENT_REPROBE_MS = 30000
const segmentsRejected = () =>
  sessionSegmentsRejectedAt !== 0 && Date.now() - sessionSegmentsRejectedAt < SEGMENT_REPROBE_MS

/* 主端点与 /status 是「桥挂载了就必存在」的端点：它们带会话段 404，只能解释为
 * 宿主没剥会话段（旧基建）。其余路径的 404 一律按业务错误对待。 */
const isSessionProbe = (url) => {
  const suffix = BASE_PATH.replace(/\/+$/, '')
  const pathname = new URL(url).pathname.replace(SESSION_SEGMENT, '')
  return pathname.endsWith(suffix) || pathname.endsWith(suffix + '/status')
}

/**
 * 把「调用者会话」写进地址。
 *
 * 工具是**另一个 HTTP 客户端**：它不经过工作台内部调用，而是向 `PPT_BRIDGE_URL`
 * 发请求。请求一旦离开进程，AsyncLocalStorage 就断了，服务端只能回落到「最近
 * 聚焦的窗口」——于是会话 A 的工具可能改到会话 B 的稿子上。把会话段写进 URL，
 * 服务端在剥挂载前缀之后就能读到它，绑定才真正落到调用者自己。
 *
 * 形态：`<origin><挂载前缀>/s/<会话id><BASE_PATH>`，例如
 * `http://<host>:<port>/capyclaw/ppt/s/session-xxx/api/desktop/works/ppt-bridge`。
 */
const sessionScoped = (base) => {
  const session = segmentsRejected() ? '' : currentSession()
  if (!session) return base
  const suffix = BASE_PATH.replace(/\/+$/, '')
  /* 不认识这个形态（异地部署的自定义基址）就原样用，别拼出坏地址。 */
  if (!base.endsWith(suffix)) return base
  const root = base.slice(0, -suffix.length).replace(/\/+$/, '')
  return root + '/s/' + encodeURIComponent(session) + suffix
}

/** 桥基址；未注入时抛错（调用方都在工具执行路径上，等于「插件没装好」）。 */
export const baseUrl = () => {
  const base = injectedBase()
  if (!base) {
    throw new Error('PPT 桥地址未注入（PPT_BRIDGE_URL 为空）：这是插件装配问题，请重启工作台或当前会话；端口由基建分配，不要手动指定。')
  }
  return sessionScoped(base)
}

/** 编辑器地址；未注入时返回空串（说明书/状态展示用，不该因此让插件加载失败）。 */
export const editorUrl = () => {
  const base = injectedBase()
  if (!base) return ''
  const suffix = BASE_PATH.replace(/\/+$/, '')
  const root = (base.endsWith(suffix) ? base.slice(0, -suffix.length) : base).replace(/\/+$/, '')
  const session = currentSession()
  /* 报给用户的地址也带会话：复制它在浏览器里打开的就是这个会话自己的界面。 */
  return root + (session ? '/s/' + encodeURIComponent(session) : '') + '/'
}

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

/* keep-alive 连接池：同 host 复用 TCP，省去每次 handshake；
 * server 关闭时 agent 自动重连，不会积压僵尸连接。 */
const keepAliveAgent = new nodeHttp.Agent({ keepAlive: true, maxSockets: 8 })

export const getDeck = () => http('GET', baseUrl())
export const get = (path) => http('GET', baseUrl() + path)
export const post = (path, body, options) => http('POST', baseUrl() + path, body, options)

/** 轻量读取（2026-10-22）：轮询只取状态，不拉 deck / 截图 base64。
 *  旧实现每次 push 回执轮询都拉完整文档（含上一张截图 2-4MB），
 *  一次工具调用最多轮询 120 次 ≈ 数百 MB 本地传输 + JSON 解析。 */
/* 路径一律单斜杠：baseUrl() 已经去掉尾斜杠，写 '//status' 会拼成
 * `.../ppt-bridge//status`，桥的路由表是 `${basePath}/status`，双斜杠只会 404
 * （embedded 形态下表现为「工具能调但读不到 deck / 状态全是默认值」）。 */
export const getStatus = () => http('GET', baseUrl() + '/status', undefined, { timeoutMs: 5000 })
export const getDeckOnly = async () => {
  let d = await http('GET', baseUrl() + '/deck', undefined, { timeoutMs: 15000 })
  /* 新编辑器先回执后镜像：等镜像追上本次指令（旧编辑器 state_seq=0，直接返回） */
  const deadline = Date.now() + 2000
  while (d.state_seq > 0 && d.state_seq < (d.applied_seq || 0) && Date.now() < deadline) {
    await sleep(getTuning().statusPollMs || 100)
    d = await http('GET', baseUrl() + '/deck', undefined, { timeoutMs: 15000 })
  }
  return d
}
export const getShot = () => http('GET', baseUrl() + '/shot', undefined, { timeoutMs: 30000 })

/** 把图片写入媒体仓，返回 `<base>/media/<sha>`（或旧宿主给的 /assets/<sha>）。
 *  POST 位置在不同宿主形态下不一样：媒体仓在 `<base>/media`（当前唯一实现），
 *  老宿主/别的插件也可能占着 `<base>/assets`、编辑器前缀下的 assets、或 origin 的 /assets。
 *  逐个试，第一次成功的位置记下来，后面的调用直接用。
 *
 *  注意：失败时必须把所有候选的失败原因一起报出来。以前只留最后一个——
 *  真因是 `/media` 500，却让人看到最后的 `/assets` 405，白查一轮。 */
let assetPostOk = ''
const assetPostCandidates = () => {
  const base = baseUrl()
  const editor = editorUrl().replace(/\/+$/, '')
  const origin = new URL(base).origin
  return [...new Set([
    assetPostOk,
    `${base}/media`,
    `${base}/assets`,
    `${editor}/assets`,
    `${origin}/assets`,
  ].filter(Boolean))]
}

export const putAsset = async (bytes, contentType = 'application/octet-stream') => {
  const payload = { data: Buffer.from(bytes).toString('base64'), contentType }
  const failures = []
  for (const url of assetPostCandidates()) {
    try {
      const out = await http('POST', url, payload, { timeoutMs: 30000 })
      if (out && (out.url || out.id)) {
        assetPostOk = url
        return out
      }
      failures.push(`${url} → 返回里没有 url/id`)
    } catch (error) {
      failures.push(`${url} → ${String(error && error.message || error).slice(0, 160)}`)
    }
  }
  throw new Error('图片没能写进媒体仓（所有候选地址都失败）：\n- ' + failures.join('\n- '))
}

/** 上传待导入的 PPTX（原始字节，不走 base64），返回临时下载地址。 */
export const uploadImport = (bytes, name = 'import.pptx', sourcePath = '') =>
  http('POST', baseUrl() + '/import-file', undefined, {
    body: Buffer.from(bytes),
    headers: {
      'content-type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'x-file-name': encodeURIComponent(String(name || 'import.pptx')),
      ...(sourcePath ? { 'x-source-path': encodeURIComponent(String(sourcePath)) } : {}),
    },
    timeoutMs: 120000,
  })

/** 读取编辑器回传的导入结果；done=false 表示仍在处理。 */
export const getImportResult = (req) => get('/import-result?req=' + encodeURIComponent(String(req || '')))

/** 稿件（唯一真源）读写：稿件在 relay 侧编译成 deck，和 deck 共用同一个工作台。 */
export const getManuscript = () => get('/ms')
export const postManuscript = (body) => post('/ms', body)

/** 本机回环请求：每条独立连接（agent:false）。
 *  2026-10-21 实测坑：fetch 连接池会在网关重启后复用僵尸 keep-alive
 *  连接，服务端把它当坏请求回 501。
 *  2026-10-31：补 connect/response 超时与响应体上限；桥挂起时不再永久卡住工具。 */
function http(method, url, body, options = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const raw = Buffer.isBuffer(options.body) ? options.body : null
    const payload = raw || (body ? Buffer.from(JSON.stringify(body)) : null)
    const headers = { ...(options.headers || {}) }
    if (payload) {
      if (!raw && !headers['content-type']) headers['content-type'] = 'application/json'
      headers['content-length'] = payload.length
    }
    const timeoutMs = Math.max(1000, Number(options.timeoutMs) || Number(getTuning().httpRequestTimeoutMs) || 15000)
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    const req = nodeHttp.request({
      hostname: u.hostname, port: u.port || 80,
      path: u.pathname + u.search, method, headers, agent: keepAliveAgent,
    }, (res) => {
      let data = ''
      let size = 0
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        size += Buffer.byteLength(chunk)
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(new Error(`bridge 响应超过 ${Math.round(MAX_RESPONSE_BYTES / 1024 / 1024)}MB 上限`))
          return
        }
        data += chunk
      })
      res.on('error', (error) => finish(reject, error))
      res.on('end', () => {
        /* 带会话段的请求成功 = 宿主认识会话段：清除兼容记录（自愈）。 */
        if (res.statusCode >= 200 && res.statusCode < 300 && SESSION_SEGMENT.test(url)) sessionSegmentsRejectedAt = 0
        if (res.statusCode < 200 || res.statusCode >= 300) {
          /* 只有「必存在端点」（主端点 / status）带会话段 404，才说明宿主是旧基建
           * （不剥会话段）：退回不带会话的地址再试一次，并记录一段时间（冷却后自动
           * 重试会话段）。资源级 404 是业务错误，原样上报——绝不能触发全局降级，
           * 否则一次普通 404 就让所有会话的工具写进「最近聚焦的窗口」（见文件头）。 */
          if (res.statusCode === 404 && !options.noSessionRetry && SESSION_SEGMENT.test(url) && isSessionProbe(url)) {
            sessionSegmentsRejectedAt = Date.now()
            return finish(resolve, http(method, url.replace(SESSION_SEGMENT, ''), body, { ...options, noSessionRetry: true }))
          }
          return finish(reject, new Error(`bridge ${method} ${url} -> HTTP ${res.statusCode} ${data.slice(0, 160)}`))
        }
        try { finish(resolve, JSON.parse(data)) }
        catch { finish(reject, new Error('bridge 返回非 JSON: ' + data.slice(0, 160))) }
      })
    })
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`bridge ${method} ${url} 超时（${timeoutMs}ms）`))
    })
    req.on('error', (error) => finish(reject, error))
    if (payload) req.write(payload)
    req.end()
  })
}

export const sleep = (ms) => new Promise(r => setTimeout(r, ms))
export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))

/** 编辑器连接必须活跃（lease 有效）才允许推送。
 *  2026-10-22：此前无窗口/租约过期时仍盲等 12~30s，实测造成 20 次
 *  25~40s 的工具超时。现在最多等 graceMs 让新窗口完成 claim，随后立即失败。
 *  2026-10-30：错误信息只说"下一步做什么"，不暴露内部租约概念。 */
export async function requireEditor(graceMs = 4000) {
  const deadline = Date.now() + graceMs
  let st = await getStatus()
  while (true) {
    if (st.owner && st.owner.live) return st
    /* headless：编辑器包压根没装，等租约是白等——直接说清楚下一步。 */
    if (st.editor_available === false) {
      throw new Error('本机未安装编辑器包 @capyclaw/ppt-editor（headless 工作台）：实时编辑不可用，稿件/导出工具照常；需要可视化编辑请安装配套 @capyclaw/ppt-suite')
    }
    if (Date.now() >= deadline) {
      /* 编辑器地址由基建给（embedded 时带 dsh 的挂载前缀），业务不拼端口。 */
      const url = editorUrl()
      throw new Error('PPT 编辑器窗口尚未连接：请打开编辑器面板'
        + (url ? `（${url}）` : '（地址见 ppt_capabilities 的 editorUrl）')
        + '，页面加载完成后会自动连接，无需其他操作')
    }
    await sleep(getTuning().statusPollMs || 200)
    st = await getStatus()
  }
}

export async function push(cmds, title) {
  if (!Array.isArray(cmds)) throw new Error('没有可执行的指令')
  if (!cmds.length && !title) throw new Error('没有可执行的指令')
  /* 解耦批：写操作在服务端执行，不依赖编辑器页面在线 */
  const doc = await post('', { cmds, title: title || '' }, { timeoutMs: 30000 })
  const seq = doc.seq
  const tuning = getTuning()
  /* 批次越大，服务端执行时间越长；固定 12s 会把合法的 100 条批次误判为超时。 */
  const baseDeadline = Number(tuning.pushBaseDeadlineMs) || 12000
  const perOp = Number(tuning.pushPerOpMs) || 0
  const deadline = Date.now() + Math.min(baseDeadline + cmds.length * perOp, 110000)
  while (Date.now() < deadline) {
    const cur = await getStatus()
    if (cur.applied_seq >= seq) {
      return { seq, applied: cur.applied, error: cur.error || '', ok: !cur.error }
    }
    await sleep(tuning.statusPollMs || 100)
  }
  return { seq, applied: 0, error: '等待编辑器应用超时（编辑器面板是否已打开？）', ok: false }
}

export const okText = (r, msg) => ({
  text: r.ok ? `${msg}（seq ${r.seq}，${r.applied} 条）` : `应用失败：${r.error}`,
})

/** 紧凑 deck 摘要；detailed 时附元素几何/颜色。 */
export function summarize(deck, detailed) {
  if (!deck || !Array.isArray(deck.slides)) return '（桥上没有 deck：编辑器未就绪）'
  const lines = [`标题：${deck.title || '未命名'}`, `共 ${deck.slides.length} 页`]
  deck.slides.forEach((s, i) => {
    const bg = s.background ? (s.background.type === 'solid' ? s.background.color : s.background.type) : '默认'
    lines.push(`[${i}] id=${s.id || '-'} 背景=${bg}`)
    ;(s.elements || []).forEach(e => {
      const holder = textHolder(e)
      if (holder) {
        const t = String(htmlOf(e) || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
        const geom = detailed ? ` (${Math.round(e.left)},${Math.round(e.top)} ${Math.round(e.width)}x${Math.round(e.height)}${e.color ? ' ' + e.color : ''})` : ''
        const label = e.type === 'text' ? '文本' : '形状文本'
        const fill = detailed && e.type === 'shape' ? ` fill=${e.fill || ''}` : ''
        lines.push(`  - ${label}#${e.id}${geom}${fill}：${t.slice(0, 80)}`)
      } else {
        const geom = detailed ? ` (${Math.round(e.left)},${Math.round(e.top)} ${Math.round(e.width)}x${Math.round(e.height)}) fill=${e.fill || ''}` : ''
        lines.push(`  - ${e.type}#${e.id}${geom}`)
      }
    })
  })
  return lines.join('\n')
}
