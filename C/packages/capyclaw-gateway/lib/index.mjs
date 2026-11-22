/**
 * 网关核心：把 `/s/<会话id>/` 这个命名空间翻译成「哪个文件」或「哪个服务」。
 *
 * 这里刻意不做的事（都是踩过的坑）：
 *   - **不缓存目标**：每次请求现读注册表、现查 services.json，重启/换端口立刻生效；
 *   - **不接受 URL 里的目标地址**：`/s/<sid>/app/x?to=http://…` 这种一律不认，
 *     否则一个前缀就成了开放代理 + SSRF；
 *   - **不做目录透传**：只发「显式发布过」的条目，URL 里的名字只是别名。
 */
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'

import { readJson, send, sendText, tokenMatches } from './http.mjs'
import { isHtmlMime, mimeFor, splitTarget, safeChild } from './paths.mjs'
import { publicItems, patchSession, readStore, sessionEntry, upsertItem, removeItem, pruneStore, writeStore } from './store.mjs'
import { resolveService } from './upstream.mjs'

export const BASE = '/s'
export const CONTROL = '/__gateway__'

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
])

/** 上游请求头白名单：只带语义必需的，`cookie` 单独处理。 */
const FORWARD_REQUEST = new Set([
  'accept', 'accept-language', 'accept-encoding', 'content-type', 'range',
  'if-none-match', 'if-modified-since', 'user-agent', 'cookie',
])

/** 上游响应头白名单：`set-cookie`/`location` 要重写，不能盲拷。 */
const FORWARD_RESPONSE = new Set([
  'cache-control', 'content-type', 'content-language', 'content-encoding', 'etag',
  'last-modified', 'expires', 'vary', 'accept-ranges', 'content-range', 'content-length',
  'x-content-type-options',
])

/* ───────────────────────── 条目解析 ───────────────────────── */

/**
 * 在一段名字里找出「最长的、已发布的条目前缀」。
 * `a/b/c.css` 会依次试 `f/a/b/c.css` → `f/a/b` → `f/a`，
 * 命中目录型条目时把剩下的部分当子路径。
 */
export function resolveItem(entry, kind, name) {
  if (!entry) return null
  const items = entry.items || {}
  const prefix = `${kind}/`
  const clean = String(name || '').replace(/^\/+/, '')
  if (!clean) return null
  const segments = clean.split('/')
  for (let take = segments.length; take >= 1; take -= 1) {
    const key = prefix + segments.slice(0, take).join('/')
    const item = items[key]
    if (!item) continue
    const rest = segments.slice(take).join('/')
    return { key, item, rest }
  }
  return null
}

/* ───────────────────────── 静态产物 ───────────────────────── */

function serveFile(req, res, file, { size, mime, immutable = false } = {}) {
  const headers = {
    'content-type': mime || mimeFor(file),
    'cache-control': immutable ? 'private, max-age=86400' : 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-length': size,
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, headers)
    res.end()
    return
  }
  res.writeHead(200, headers)
  const stream = fs.createReadStream(file)
  stream.on('error', () => { try { res.destroy() } catch { /* 已断开 */ } })
  stream.pipe(res)
}

function redirect301(res, location) {
  res.writeHead(301, { location, 'cache-control': 'no-store', 'content-length': 0 })
  res.end()
}

function notFoundPage(res, message, { sid = '', kind = 'f', name = '' } = {}) {
  const body = `<!doctype html><meta charset="utf-8">
<title>404 · 网关</title>
<style>body{font:15px/1.6 system-ui,"Segoe UI",sans-serif;max-width:44rem;margin:12vh auto;padding:0 1.5rem;color:#1f2328}
code{background:#f2f4f7;padding:.1em .35em;border-radius:4px}
h1{font-size:1.3rem;margin:0 0 .8rem}p{margin:.4rem 0;color:#4a5563}</style>
<h1>这个地址没有对应的产物</h1>
<p>${escapeHtml(message)}</p>
<p>会话 <code>${escapeHtml(sid || '(空)')}</code> · 类型 <code>${escapeHtml(kind)}</code> · 名字 <code>${escapeHtml(name || '(空)')}</code></p>
<p>产物是「显式发布」的：只有调用过 <code>gateway_publish</code>（或直接 PUT 控制面）之后，这个地址才会存在。</p>`
  sendText(res, 404, body, 'text/html; charset=utf-8')
}

/* HTML 转义不在这里实现：全仓只有 @capyclaw/plugin-kit/util/http 一份。 */
import { escapeHtml } from '@capyclaw/plugin-kit/util/http'

export { escapeHtml }

/* ───────────────────────── 上游反代 ───────────────────────── */

function rewriteSetCookie(value, mountPath) {
  /* `Path=/` 会被浏览器当成整个 10170 的 cookie，必须收窄到这条应用自己的前缀下。 */
  return String(value).replace(/(;\s*path=)(\/[^;]*)?/i, (_all, head, _old) => `${head}${mountPath}/`)
}

function rewriteLocation(value, origin, mountPath) {
  const text = String(value)
  try {
    const url = new URL(text, origin)
    if (url.origin !== origin) return text
    const rest = `${url.pathname}${url.search}`
    return `${mountPath}${rest === '/' ? '/' : rest}`
  } catch {
    return text
  }
}

function proxy(req, res, { origin, mountPath, upstreamPath }) {
  let target
  try {
    target = new URL(upstreamPath || '/', origin)
  } catch {
    return send(res, 502, { ok: false, error: '上游地址拼接失败' })
  }
  const lib = target.protocol === 'https:' ? https : http
  const headers = {}
  for (const [key, value] of Object.entries(req.headers)) {
    if (FORWARD_REQUEST.has(key)) headers[key] = value
  }
  /* 让上游知道自己在哪个公共前缀下——<img>/<a> 这类不带前缀的相对地址要靠它修正。 */
  headers['x-forwarded-prefix'] = mountPath
  headers['x-forwarded-host'] = req.headers.host || ''
  const upstream = lib.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    method: req.method,
    path: `${target.pathname}${target.search}`,
    headers,
    timeout: 30_000,
  }, (up) => {
    const out = {}
    for (const [key, value] of Object.entries(up.headers)) {
      if (!FORWARD_RESPONSE.has(key)) continue
      out[key] = value
    }
    if (up.headers['set-cookie']) {
      out['set-cookie'] = up.headers['set-cookie'].map((one) => rewriteSetCookie(one, mountPath))
    }
    if (up.headers.location) {
      out.location = rewriteLocation(up.headers.location, origin, mountPath)
    }
    res.writeHead(up.statusCode || 502, out)
    up.pipe(res)
  })
  upstream.on('timeout', () => upstream.destroy(new Error('上游超时')))
  upstream.on('error', (error) => {
    if (res.headersSent) { try { res.destroy() } catch { /* ignore */ } return }
    send(res, 502, {
      ok: false,
      error: `上游没在服务（${origin}）：${String(error?.message || error)}`,
      hint: '服务可能已重启或换端口；网关每次请求都会重新查发现表，刷新一次即可。',
    })
  })
  req.on('aborted', () => upstream.destroy())
  req.pipe(upstream)
}

/* ───────────────────────── 页面 ───────────────────────── */

function pageShell(title, inner) {
  return `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark}
body{font:14px/1.65 system-ui,"Segoe UI","Microsoft YaHei",sans-serif;max-width:52rem;margin:6vh auto;padding:0 1.5rem;color:#1f2328}
h1{font-size:1.25rem;margin:0 0 1.2rem}
h2{font-size:.95rem;margin:2rem 0 .6rem;color:#57606a;font-weight:600}
ul{list-style:none;padding:0;margin:0}
li{padding:.5rem .7rem;border:1px solid #e3e6ea;border-radius:8px;margin-bottom:.45rem;display:flex;gap:.7rem;align-items:baseline}
li .k{font-family:ui-monospace,Consolas,monospace;font-size:.86rem;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
li .t{font-size:.76rem;color:#6b7280;border:1px solid #e3e6ea;border-radius:999px;padding:0 .45rem}
a{color:#0969da;text-decoration:none}a:hover{text-decoration:underline}
p.note{color:#6b7280;font-size:.86rem}
code{background:#f2f4f7;padding:.1em .35em;border-radius:4px;font-size:.86em}
</style>${inner}`
}

/* 状态值可能是对象，摊平成一行的形式给人看；太长就截断，页面上不该出现大块 JSON。 */
function stateValue(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > 240 ? `${text.slice(0, 237)}…` : text
}

function sessionPage(sid, entry, { origin = '' } = {}) {
  const items = publicItems(entry)
  const state = Object.entries(entry?.state || {}).filter(([, value]) => value !== undefined && value !== null)
  const groups = new Map([['f', []], ['app', []]])
  for (const item of items) {
    const kind = item.key.startsWith('app/') ? 'app' : 'f'
    groups.get(kind).push(item)
  }
  const row = (item) => {
    const kind = item.key.slice(0, item.key.indexOf('/'))
    const name = item.key.slice(item.key.indexOf('/') + 1)
    const href = `${BASE}/${encodeURIComponent(sid)}/${kind}/${name.split('/').map(encodeURIComponent).join('/')}`
    const label = item.label ? `${item.label} ` : ''
    return `<li><a class="k" href="${href}">${escapeHtml(name)}</a><span class="t">${escapeHtml(label || kind)}</span></li>`
  }
  const files = groups.get('f')
  const apps = groups.get('app')
  const selfUrl = `${origin}${BASE}/${encodeURIComponent(sid)}/`
  const stateRows = state
    .map(([key, value]) => `<li><code>${escapeHtml(key)}</code><span class="k">${escapeHtml(stateValue(value))}</span></li>`)
    .join('')
  const body = `
<h1>会话 <code>${escapeHtml(sid)}</code></h1>
<p class="note">这个会话的地址：<code>${escapeHtml(selfUrl)}</code>（端口不出现在地址里，换机换端口都还是这个）</p>
${entry?.label ? `<p class="note">${escapeHtml(entry.label)}</p>` : ''}
${entry?.workspace ? `<p class="note">工作区：<code>${escapeHtml(entry.workspace)}</code></p>` : ''}
${entry?.updatedAt ? `<p class="note">最近更新：<code>${escapeHtml(entry.updatedAt)}</code></p>` : ''}
${state.length ? `<h2>会话状态（关掉再打开从这里接着走）</h2><ul>${stateRows}</ul>` : ''}
${files.length ? `<h2>产物</h2><ul>${files.map(row).join('')}</ul>` : '<p class="note">还没有发布过静态产物。</p>'}
${apps.length ? `<h2>应用</h2><ul>${apps.map(row).join('')}</ul>` : ''}
<p class="note">这个页面只是索引；真正要给别人看的地址是上面每一条的链接。</p>`
  return pageShell(`会话 ${sid} · 网关`, body)
}

function rootPage(store) {
  /* 最近改过的排前面：用户「关掉再打开」时先要看到的就是上一次那个会话。 */
  const entries = Object.entries(store.entries || {})
    .sort((a, b) => String(b[1]?.updatedAt || '').localeCompare(String(a[1]?.updatedAt || '')))
  const rows = entries
    .map(([sid, entry]) => {
      const count = Object.keys(entry?.items || {}).length
      const stated = Object.keys(entry?.state || {}).length
      const bits = []
      if (count) bits.push(`${count} 条产物`)
      if (stated) bits.push(`${stated} 项状态`)
      if (!bits.length) bits.push('空')
      if (entry?.updatedAt) bits.push(String(entry.updatedAt).replace('T', ' ').slice(0, 16))
      return `<li><a class="k" href="${BASE}/${encodeURIComponent(sid)}/">${escapeHtml(sid)}</a>`
        + `<span class="t">${escapeHtml(bits.join(' · '))}</span></li>`
    })
    .join('')
  const body = `
<h1>统一入口</h1>
<p class="note">每个会话一个地址：<code>${BASE}/&lt;会话id&gt;/</code>。端口不出现在任何链接里；关掉再打开，产物和会话状态都还在这一页。</p>
${entries.length ? `<h2>所有会话（${entries.length}）</h2><ul>${rows}</ul>` : '<p class="note">还没有任何会话记过状态、也没发布过产物。</p>'}`
  return pageShell('统一入口 · 网关', body)
}

/* ───────────────────────── 主处理器 ───────────────────────── */

/**
 * 处理 `/s/...` 的读请求。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{store?:object}} [options]
 */
export function handleRead(req, res, options = {}) {
  const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
  const pathname = url.pathname.replace(/\/+$/, '') || '/'
  const trailingSlash = /\/$/.test(url.pathname)

  if (pathname === BASE || pathname === '/') {
    if (!trailingSlash && pathname === BASE) return redirect301(res, `${BASE}/`)
    const store = options.store || readStore()
    return sendText(res, 200, rootPage(store), 'text/html; charset=utf-8')
  }

  const rest = pathname.slice(BASE.length)
  const segments = rest.split('/').filter(Boolean)
  if (!segments.length) return sendText(res, 200, rootPage(options.store || readStore()), 'text/html; charset=utf-8')

  let sid
  try {
    sid = decodeURIComponent(segments[0])
  } catch {
    return notFoundPage(res, '会话 id 的百分号转义不合法')
  }

  const store = options.store || readStore()
  const entry = sessionEntry(store, sid)

  /* `/s/<sid>` 少尾斜杠：必须 301 补上。
   * 不补的话浏览器会把 document.baseURI 算到上一级，页面里的 `./app.js`
   * 全部解析到别处，表现为「白屏、控制台一堆 404」——这是台账里记过的真实事故。 */
  if (segments.length === 1 && !trailingSlash) return redirect301(res, `${BASE}/${encodeURIComponent(sid)}/`)
  if (segments.length === 1) {
    if (!entry) return notFoundPage(res, '这个会话还没有发布过任何产物', { sid })
    /* origin 只用来把「这个会话的地址」整条显示出来（复制给别人用）；
     * 用 Host 头是安全的：它只进页面文本，且已经过 escapeHtml。 */
    const origin = `http://${String(req.headers.host || '127.0.0.1:10170')}`
    return sendText(res, 200, sessionPage(sid, entry, { origin }), 'text/html; charset=utf-8')
  }

  const target = splitTarget(rest)
  if (!target) return notFoundPage(res, '地址形状不认识（应为 /s/<会话id>/f/<名字>）', { sid })
  if (!entry) return notFoundPage(res, '这个会话还没有发布过任何产物', { sid, kind: target.kind, name: target.name })
  if (!target.name) return redirect301(res, `${BASE}/${encodeURIComponent(sid)}/`)

  const hit = resolveItem(entry, target.kind, target.name)
  if (!hit) return notFoundPage(res, '没有这个条目', { sid, kind: target.kind, name: target.name })

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, 405, { ok: false, error: '产物只读；写入请走控制面' }, { allow: 'GET, HEAD' })
  }

  if (target.kind === 'app') {
    const resolved = resolveService(hit.item.serviceId)
    if (!resolved.ok) {
      return send(res, resolved.status === 503 ? 503 : resolved.status, {
        ok: false, error: resolved.error,
        hint: '服务没起来时网关不会替你拉起它——用 broker 的控制面启动，或让套件自己启。',
      })
    }
    const mountPath = `${BASE}/${encodeURIComponent(sid)}/app/${hit.key.slice(4)}`
    const suffix = hit.rest ? `/${hit.rest}` : ''
    return proxy(req, res, {
      origin: resolved.origin,
      mountPath,
      upstreamPath: `${suffix || '/'}${url.search}`,
    })
  }

  /* 静态产物：单文件条目直接发；目录条目拿子路径，缺省补 index.html。 */
  if (hit.item.kind === 'dir') {
    const sub = hit.rest || ''
    const child = safeChild(hit.item.absPath, sub || 'index.html')
    if (!child.ok) return notFoundPage(res, child.error, { sid, kind: 'f', name: target.name })
    if (child.isDirectory) {
      if (!trailingSlash) return redirect301(res, `${url.pathname}/`)
      const index = safeChild(hit.item.absPath, `${sub ? `${sub}/` : ''}index.html`)
      if (!index.ok) return notFoundPage(res, '目录里没有 index.html', { sid, kind: 'f', name: target.name })
      return serveFile(req, res, index.real, { size: index.size, mime: 'text/html; charset=utf-8' })
    }
    return serveFile(req, res, child.real, { size: child.size, mime: mimeFor(child.real) })
  }

  const file = hit.item.absPath
  if (!file) return notFoundPage(res, '条目没有绑定文件', { sid, kind: 'f', name: target.name })
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return notFoundPage(res, '产物文件已不存在（可能被清理或改名）', { sid, kind: 'f', name: target.name })
  }
  if (!stat.isFile()) return notFoundPage(res, '条目指向的不是文件', { sid, kind: 'f', name: target.name })
  const mime = hit.item.mime || mimeFor(file)
  if (isHtmlMime(mime) && !trailingSlash && target.name.endsWith('/')) {
    return redirect301(res, `${url.pathname}/`)
  }
  return serveFile(req, res, file, { size: stat.size, mime })
}

/* ───────────────────────── 发布原语 ───────────────────────── */

/** 条目在 URL 里的形状（单文件不带尾斜杠，目录带尾斜杠）。 */
export function itemUrl(sid, key, { dir = false } = {}) {
  const encoded = String(key).split('/').map(encodeURIComponent).join('/')
  return `${BASE}/${encodeURIComponent(sid)}/${encoded}${dir ? '/' : ''}`
}

/**
 * 发布一个静态产物（单文件或整个目录）。
 *
 * 控制面与工具面共用这一段：两边都只是「把已经校验过的绝对路径写进注册表」，
 * 差别只在错误怎么回（JSON 还是工具结果）。
 */
export function publishStaticItem({ sid, name, absPath, dirPath, mime, label = '', expiresAt = 0, workspace = '', sessionLabel = '' }) {
  const isDir = Boolean(dirPath)
  const target = isDir ? dirPath : absPath
  const stat = fs.statSync(target)
  if (isDir && !stat.isDirectory()) throw new Error(`不是目录：${target}`)
  if (!isDir && !stat.isFile()) throw new Error(`不是文件：${target}`)
  const store = readStore()
  const key = `f/${name}`
  const item = isDir
    ? {
      kind: 'dir',
      absPath: fs.realpathSync(dirPath),
      mime: 'text/html; charset=utf-8',
      label: label || path.basename(dirPath),
      expiresAt: Number(expiresAt || 0) || 0,
    }
    : {
      kind: 'static',
      absPath: fs.realpathSync(absPath),
      mime: mime || mimeFor(absPath),
      label: label || path.basename(absPath),
      expiresAt: Number(expiresAt || 0) || 0,
    }
  const { created } = upsertItem(store, sid, key, item, { label: sessionLabel, workspace })
  writeStore(store)
  return { created, key, item, url: itemUrl(sid, key, { dir: isDir }) }
}

/**
 * 发布一个上游应用。**只认服务 id**：地址由 services.json 现场给出，
 * 这样 broker 重启换端口也不影响已经发出去的链接。
 */
export function publishUpstreamItem({ sid, name, serviceId, label = '', ttl = 0, workspace = '', sessionLabel = '' }) {
  const store = readStore()
  const key = `app/${name}`
  const item = {
    kind: 'upstream',
    serviceId,
    label: label || serviceId,
    expiresAt: Number(ttl || 0) ? Date.now() + Number(ttl) * 1000 : 0,
  }
  const { created } = upsertItem(store, sid, key, item, { label: sessionLabel, workspace })
  writeStore(store)
  return { created, key, item, url: itemUrl(sid, key) }
}

/**
 * 会话本身的样子：状态 + 条目 + 地址。控制面与工具面共用同一个形状，
 * 免得「HTTP 返回的字段」和「工具返回的字段」各写一套之后慢慢对不上。
 */
export function describeSession(sid) {
  const entry = sessionEntry(readStore(), sid)
  if (!entry) return null
  return {
    sessionId: entry.sessionId,
    label: entry.label,
    workspace: entry.workspace,
    updatedAt: entry.updatedAt,
    state: entry.state,
    url: `${BASE}/${encodeURIComponent(sid)}/`,
    items: publicItems(entry).map((item) => ({
      ...item,
      url: itemUrl(sid, item.key, { dir: item.kind === 'dir' }),
    })),
  }
}

/**
 * 记会话状态（浅合并；值为 null 表示擦掉该键）。
 * 这是「关掉再打开接着走」的唯一写入点：状态落在 gateway.json 里，重启不丢。
 */
export function recordSession(sid, patch = {}) {
  const store = readStore()
  patchSession(store, sid, patch)
  writeStore(store)
  return describeSession(sid)
}

/** 给工具面用的只读视图：某个会话（或全部会话）已发布的条目。 */
export function listEntries(workspace = '') {
  const store = readStore()
  const out = []
  for (const [sid, entry] of Object.entries(store.entries || {})) {
    if (workspace && entry?.workspace !== workspace) continue
    for (const item of publicItems(entry)) {
      out.push({
        sid,
        key: item.key,
        kind: item.kind,
        label: item.label,
        serviceId: item.serviceId,
        url: itemUrl(sid, item.key, { dir: item.kind === 'dir' }),
      })
    }
  }
  return out
}

/** 删一个条目（工具面与控制面共用）。返回是否真的删掉了。 */
export function deleteEntry(sid, key) {
  const store = readStore()
  if (!removeItem(store, sid, key)) return false
  writeStore(store)
  return true
}

/* ───────────────────────── 控制面 ───────────────────────── */

/**
 * 控制面：发布/删除/列表/GC。全部要求 token（由调用方在 plugin 层校验）。
 *
 * 形状：
 *   PUT    /__gateway__/s/<sid>/f/<name>     { path | dirPath, mime?, label?, expiresAt? }
 *   PUT    /__gateway__/s/<sid>/app/<name>   { serviceId, label?, ttl? }
 *   DELETE /__gateway__/s/<sid>/<kind>/<name>
 *   GET    /__gateway__/s/<sid>               会话本身：状态 + 条目 + 地址
 *   PUT    /__gateway__/s/<sid>/state         { label?, workspace?, state? } 浅合并
 *   DELETE /__gateway__/s/<sid>              整个会话
 *   GET    /__gateway__/list[?workspace=]
 *   POST   /__gateway__/gc
 *   GET    /__gateway__/health
 */
export async function handleControl(req, res, { token, onStore } = {}) {
  const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
  const pathname = url.pathname.replace(/\/+$/, '') || CONTROL
  const route = `${req.method} ${pathname}`

  if (route === 'GET /__gateway__/health') {
    return send(res, 200, { ok: true, service: 'gateway', control: CONTROL, base: BASE })
  }

  if (!tokenMatches(token, req.headers['x-gateway-token'])) {
    return send(res, 401, { ok: false, error: '需要 x-gateway-token（文件默认在 $DSH_HOME/gateway-token）' })
  }

  if (route === 'GET /__gateway__/list') {
    const store = readStore()
    const workspace = url.searchParams.get('workspace') || ''
    const entries = {}
    for (const [sid, entry] of Object.entries(store.entries || {})) {
      if (workspace && entry?.workspace !== workspace) continue
      entries[sid] = {
        sessionId: entry?.sessionId || sid,
        label: entry?.label || '',
        workspace: entry?.workspace || '',
        updatedAt: entry?.updatedAt || '',
        state: entry?.state && typeof entry.state === 'object' ? entry.state : {},
        items: publicItems(entry).map((item) => ({
          ...item,
          url: `${BASE}/${encodeURIComponent(sid)}/${item.key}`,
        })),
      }
    }
    return send(res, 200, { ok: true, updatedAt: store.updatedAt, entries })
  }

  if (route === 'POST /__gateway__/gc') {
    const store = readStore()
    const removed = pruneStore(store)
    if (removed) onStore ? onStore(store) : writeStore(store)
    return send(res, 200, { ok: true, removed })
  }

  const tail = pathname.slice(CONTROL.length).replace(/^\/+/, '')
  const segments = tail.split('/').filter(Boolean)
  if (segments[0] !== 's' || segments.length < 2) {
    return send(res, 404, { ok: false, error: `未知端点 ${route}` })
  }
  let sid
  try {
    sid = decodeURIComponent(segments[1])
  } catch {
    return send(res, 400, { ok: false, error: '会话 id 转义不合法' })
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sid)) {
    return send(res, 400, { ok: false, error: `会话 id 形状不合法：${sid}` })
  }

  const kind = segments[2]
  if (req.method === 'DELETE' && !kind) {
    const store = readStore()
    if (!store.entries?.[sid]) return send(res, 404, { ok: false, error: '没有这个会话' })
    delete store.entries[sid]
    onStore ? onStore(store) : writeStore(store)
    return send(res, 200, { ok: true, removed: sid })
  }

  /* 会话本身：GET 读状态，PUT/POST /s/<sid>/state 写状态。
   * 状态是「关掉再打开还能接着走」的唯一来源，所以它和条目一样落在 gateway.json 里。 */
  if (!kind) {
    if (req.method !== 'GET') {
      return send(res, 405, { ok: false, error: `${route} 不支持` }, { allow: 'GET, DELETE' })
    }
    const session = describeSession(sid)
    if (!session) return send(res, 404, { ok: false, error: '没有这个会话' })
    return send(res, 200, { ok: true, session })
  }

  if (kind === 'state') {
    if (req.method !== 'PUT' && req.method !== 'POST') {
      return send(res, 405, { ok: false, error: `${route} 不支持` }, { allow: 'PUT, POST' })
    }
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      return send(res, error.status || 400, { ok: false, error: error.message })
    }
    const patch = {}
    if (typeof body.label === 'string' && body.label) patch.label = body.label
    if (typeof body.workspace === 'string' && body.workspace) patch.workspace = body.workspace
    if (body.state !== undefined) {
      if (!body.state || typeof body.state !== 'object' || Array.isArray(body.state)) {
        return send(res, 400, { ok: false, error: 'state 必须是对象（键值对）' })
      }
      const keys = Object.keys(body.state)
      if (keys.length > 32) return send(res, 400, { ok: false, error: 'state 最多 32 个键' })
      const bad = keys.find((key) => !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(key))
      if (bad) return send(res, 400, { ok: false, error: `state 的键不合法：${bad}` })
      if (JSON.stringify(body.state).length > 16 * 1024) {
        return send(res, 400, { ok: false, error: 'state 序列化后不能超过 16KB' })
      }
      patch.state = body.state
    }
    if (!Object.keys(patch).length) return send(res, 400, { ok: false, error: '没有可写字段（label / workspace / state）' })
    const store = readStore()
    patchSession(store, sid, patch)
    onStore ? onStore(store) : writeStore(store)
    return send(res, 200, { ok: true, session: describeSession(sid) })
  }

  if (kind !== 'f' && kind !== 'app') {
    return send(res, 400, { ok: false, error: '类型只能是 f（静态产物）或 app（上游应用）' })
  }
  let name
  try {
    name = segments.slice(3).map(decodeURIComponent).join('/')
  } catch {
    return send(res, 400, { ok: false, error: '名字转义不合法' })
  }
  if (!name) return send(res, 400, { ok: false, error: '缺少名字' })
  if (name.split('/').some((segment) => !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(segment))) {
    return send(res, 400, { ok: false, error: `名字不合法：${name}（逐段只允许字母数字 . _ -，且不能以点开头）` })
  }
  const key = `${kind}/${name}`

  if (req.method === 'DELETE') {
    const store = readStore()
    if (!removeItem(store, sid, key)) return send(res, 404, { ok: false, error: '没有这个条目' })
    onStore ? onStore(store) : writeStore(store)
    return send(res, 200, { ok: true, removed: key })
  }

  if (req.method !== 'PUT' && req.method !== 'POST') {
    return send(res, 405, { ok: false, error: `${route} 不支持` }, { allow: 'PUT, POST, DELETE' })
  }

  let body
  try {
    body = await readJson(req)
  } catch (error) {
    return send(res, error.status || 400, { ok: false, error: error.message })
  }

  const store = readStore()
  const meta = { label: body.label, workspace: body.workspace }

  if (kind === 'f') {
    const absPath = typeof body.path === 'string' ? body.path : ''
    const dirPath = typeof body.dirPath === 'string' ? body.dirPath : ''
    if (!absPath && !dirPath) return send(res, 400, { ok: false, error: '需要 path（单文件）或 dirPath（目录）' })
    if (absPath && dirPath) return send(res, 400, { ok: false, error: 'path 与 dirPath 只能给一个' })
    if (!path.isAbsolute(absPath || dirPath)) return send(res, 400, { ok: false, error: '必须给绝对路径' })
    if (absPath) {
      let stat
      try {
        stat = fs.statSync(absPath)
      } catch {
        return send(res, 400, { ok: false, error: `文件不存在：${absPath}` })
      }
      if (!stat.isFile()) return send(res, 400, { ok: false, error: `不是文件：${absPath}` })
      const item = {
        kind: 'static',
        absPath: fs.realpathSync(absPath),
        mime: body.mime || mimeFor(absPath),
        label: body.label || path.basename(absPath),
        expiresAt: Number(body.expiresAt || 0) || 0,
      }
      const { created } = upsertItem(store, sid, key, item, meta)
      onStore ? onStore(store) : writeStore(store)
      return send(res, created ? 201 : 200, {
        ok: true, created, key, sessionId: sid,
        url: `${BASE}/${encodeURIComponent(sid)}/${kind}/${name.split('/').map(encodeURIComponent).join('/')}`,
      })
    }
    let stat
    try {
      stat = fs.statSync(dirPath)
    } catch {
      return send(res, 400, { ok: false, error: `目录不存在：${dirPath}` })
    }
    if (!stat.isDirectory()) return send(res, 400, { ok: false, error: `不是目录：${dirPath}` })
    const item = {
      kind: 'dir',
      absPath: fs.realpathSync(dirPath),
      mime: 'text/html; charset=utf-8',
      label: body.label || path.basename(dirPath),
      expiresAt: Number(body.expiresAt || 0) || 0,
    }
    const { created } = upsertItem(store, sid, key, item, meta)
    onStore ? onStore(store) : writeStore(store)
    return send(res, created ? 201 : 200, {
      ok: true, created, key, sessionId: sid, kind: 'dir',
      url: `${BASE}/${encodeURIComponent(sid)}/${kind}/${name.split('/').map(encodeURIComponent).join('/')}/`,
    })
  }

  /* app：只认服务 id，不认地址——地址由 services.json 现场给出。 */
  const serviceId = typeof body.serviceId === 'string' ? body.serviceId.trim() : ''
  if (!serviceId) return send(res, 400, { ok: false, error: '需要 serviceId（服务 id，不是地址）' })
  const item = {
    kind: 'upstream',
    serviceId,
    label: body.label || serviceId,
    expiresAt: Number(body.ttl || 0) ? Date.now() + Number(body.ttl) * 1000 : 0,
  }
  const { created } = upsertItem(store, sid, key, item, meta)
  onStore ? onStore(store) : writeStore(store)
  return send(res, created ? 201 : 200, {
    ok: true, created, key, sessionId: sid, serviceId,
    url: `${BASE}/${encodeURIComponent(sid)}/${kind}/${name.split('/').map(encodeURIComponent).join('/')}`,
  })
}
