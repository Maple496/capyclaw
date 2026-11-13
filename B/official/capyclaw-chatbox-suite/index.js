/**
 * @capyclaw/chatbox-suite —— 宿主半。
 *
 * 一个「表面」（surface）：`/capyclaw/chatbox/`。浮标（portal-hud）把它和 ppt 工作台
 * 并列成同一个窗口资源 —— 谁被点开，谁就占那唯一一扇浮窗。
 *
 *   GET  /capyclaw/chatbox/            → 页面（窗口里的全部内容）
 *   GET  /capyclaw/chatbox/s/<会话>/    → 同上，会话写在路径里（浮窗换会话只换地址）
 *   GET  /capyclaw/chatbox/api/state?session=<会话>  → { ok, sessionId, label, messages, running }
 *   POST /capyclaw/chatbox/api/send    → { sessionId, text } 发一条用户消息
 *
 * 数据全部走宿主自己的服务，页面不碰 /api 网关：
 *   读：`ctx.sessions.get(id).deriveMessages()`（活的），退路 `ctx.sessionQuery.listEvents(id)`（冷的）
 *   写：`ctx.agents.get(id).followup(...)`（首选），退路 `ctx.sessionController.prompt(...)`
 *
 * 边界：只动自己的工作台台账条目；不写会话日志（发消息永远走官方通道，不 append 事件）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'chatbox-suite'
export const inject = ['webServer']

const PREFIX = '/capyclaw/chatbox'
const HOME = String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
const ACTIVITY_ID = 'chatbox'
const ACTIVITY_TITLE = '会话小窗'

/** 取可选服务：任何一侧没装都不算致命，调用点自己降级。 */
function service(ctx, key) {
  try {
    return ctx && typeof ctx.get === 'function' ? ctx.get(key) : undefined
  } catch {
    return undefined
  }
}

/** 只保留正文：工具调用、图片等非文本片段在窗口里不占地方。 */
function partText(part) {
  if (typeof part === 'string') return part
  if (!part || typeof part !== 'object') return ''
  if (typeof part.text === 'string') return part.text
  if (part.type === 'image') return '[图片]'
  return ''
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(partText).filter(Boolean).join('\n').trim()
}

/** 模型消息 / 日志事件 → 窗口里的气泡。 */
function toBubble(message, index) {
  if (!message || typeof message !== 'object') return null
  const role = String(message.role || '')
  const text = contentText(message.content)
  if (!text) return null
  if (role !== 'user' && role !== 'assistant') return null
  return { id: `m${index}`, role, text }
}

/** 冷会话：从日志里逐事件取正文（`user/message` 与 `assistant/message`）。 */
function bubblesFromEvents(events) {
  const rows = []
  let index = 0
  for (const event of Array.isArray(events) ? events : []) {
    const type = String((event && event.type) || '')
    let content = null
    let role = ''
    if (type === 'user/message') {
      content = event.data && event.data.content
      role = 'user'
    } else if (type === 'assistant/message') {
      content = event.data && event.data.message && event.data.message.content
      role = 'assistant'
    } else continue
    const text = contentText(content)
    if (!text) continue
    rows.push({ id: `e${index}`, role, text })
    index += 1
  }
  return rows
}

/** 会话标题：统一入口台账里有就拿来当窗口标题，没有就露一段会话 id。 */
function readLabel(sessionId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(HOME, 'gateway.json'), 'utf8'))
    const entry = parsed && parsed.entries ? parsed.entries[sessionId] : null
    const label = String((entry && entry.label) || '').trim()
    if (label) return label
  } catch {
    /* 台账读不到不影响窗口 */
  }
  return ''
}

function shortSession(sessionId) {
  const text = String(sessionId || '')
  const hit = text.match(/([0-9a-f]{8})-[0-9a-f]{4}/i)
  return hit ? hit[1] : text.slice(0, 8)
}

async function readState(ctx, sessionId) {
  const sid = String(sessionId || '').trim()
  if (!sid) return { ok: false, error: '缺少 session', sessionId: '' }
  const label = readLabel(sid)
  const sessions = service(ctx, 'sessions')
  const live = sessions && typeof sessions.get === 'function' ? sessions.get(sid) : null
  if (live && typeof live.deriveMessages === 'function') {
    let running = false
    try {
      running = live.running === true
    } catch {
      running = false
    }
    const messages = []
    const derived = live.deriveMessages()
    for (let index = 0; index < derived.length; index += 1) {
      const bubble = toBubble(derived[index], index)
      if (bubble) messages.push(bubble)
    }
    return { ok: true, sessionId: sid, label, live: true, running, messages }
  }
  const query = service(ctx, 'sessionQuery')
  if (query && typeof query.listEvents === 'function') {
    let events = []
    try {
      events = await query.listEvents(sid)
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error), sessionId: sid, label }
    }
    return { ok: true, sessionId: sid, label, live: false, running: false, messages: bubblesFromEvents(events) }
  }
  return { ok: false, error: '读不了这个会话：sessions / sessionQuery 都不可用', sessionId: sid, label }
}

async function sendMessage(ctx, sessionId, text) {
  const sid = String(sessionId || '').trim()
  const body = String(text || '').trim()
  if (!sid) throw new Error('缺少 session')
  if (!body) throw new Error('消息是空的')
  const agents = service(ctx, 'agents')
  const agent = agents && typeof agents.get === 'function' ? agents.get(sid) : null
  if (agent && typeof agent.followup === 'function') {
    await agent.followup({ content: [{ type: 'text', text: body }], source: { kind: 'user' } })
    return { ok: true, via: 'followup' }
  }
  const controller = service(ctx, 'sessionController')
  if (controller && typeof controller.prompt === 'function') {
    await controller.prompt({
      sessionId: sid,
      content: [{ type: 'text', text: body }],
      requestId: `chatbox-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    })
    return { ok: true, via: 'prompt' }
  }
  throw new Error('发不出去：agents / sessionController 都不可用')
}

/* ---------------------------------------------------------------- 页面 */

function pageHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>会话小窗</title>
<style>
  :root {
    --bg: #ffffff; --fg: #1f2d3d; --muted: #6b7280; --line: #e5e7eb;
    --card: #f3f4f6; --accent: #2563eb; --accent-fg: #ffffff; --bubble-user: #2563eb;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #12151c; --fg: #e8ecf3; --muted: #9aa4b2; --line: #2a3040;
      --card: #1b2130; --accent: #4f8cff; --accent-fg: #ffffff; --bubble-user: #2f6df6;
    }
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    background: var(--bg); color: var(--fg);
    font: 13px/1.6 "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif;
    display: flex; flex-direction: column; overflow: hidden;
  }
  header {
    flex: none; display: flex; align-items: center; gap: 8px;
    padding: 8px 12px; border-bottom: 1px solid var(--line);
  }
  #title { font-weight: 600; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #sid { color: var(--muted); font-size: 11px; font-family: ui-monospace, Consolas, monospace; }
  #dot { width: 7px; height: 7px; border-radius: 50%; background: #22c55e; flex: none; }
  #dot.busy { background: var(--accent); animation: pulse 1.1s ease-in-out infinite; }
  #dot.bad { background: #ef4444; }
  @keyframes pulse { 50% { opacity: .25; } }
  #log { flex: 1 1 auto; overflow-y: auto; overflow-x: hidden; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
  .row { display: flex; width: 100%; min-width: 0; }
  .row.user { justify-content: flex-end; }
  .bubble {
    max-width: 84%; padding: 7px 10px; border-radius: 10px; white-space: pre-wrap;
    word-break: break-word; overflow-wrap: anywhere; background: var(--card); border: 1px solid var(--line);
  }
  .row.user .bubble { background: var(--bubble-user); border-color: transparent; color: var(--accent-fg); }
  .empty { color: var(--muted); text-align: center; margin: auto; padding: 20px; }
  footer { flex: none; border-top: 1px solid var(--line); padding: 8px; display: flex; gap: 8px; align-items: flex-end; }
  textarea {
    flex: 1 1 auto; resize: none; min-height: 34px; max-height: 120px; padding: 7px 9px;
    border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: var(--fg);
    font: inherit; outline: none;
  }
  textarea:focus { border-color: var(--accent); }
  button {
    flex: none; height: 34px; padding: 0 14px; border-radius: 8px; border: 0;
    background: var(--accent); color: var(--accent-fg); font: inherit; cursor: pointer;
  }
  button[disabled] { opacity: .45; cursor: default; }
</style>
</head>
<body>
<header>
  <span id="dot"></span>
  <span id="title">会话</span>
  <span id="sid"></span>
</header>
<div id="log"><div class="empty">正在装载会话…</div></div>
<footer>
  <textarea id="input" rows="1" placeholder="发消息…（Enter 发送，Shift+Enter 换行）"></textarea>
  <button id="send" type="button">发送</button>
</footer>
<script>
(function () {
  var POLL = 1500
  /* 页面可能挂在 /capyclaw/chatbox/s/<会话>/ 下，相对路径会指到会话子路径里去，所以写绝对前缀。 */
  var BASE = '${PREFIX}'
  var path = location.pathname
  var hit = path.match(/\\/s\\/([^/]+)/)
  var sid = hit ? decodeURIComponent(hit[1]) : ''
  if (!sid) {
    var q = new URLSearchParams(location.search).get('session')
    if (q) sid = q
  }
  var elLog = document.getElementById('log')
  var elInput = document.getElementById('input')
  var elSend = document.getElementById('send')
  var elDot = document.getElementById('dot')
  var elTitle = document.getElementById('title')
  var elSid = document.getElementById('sid')
  var lastKey = ''
  var sending = false

  function esc(text) {
    return String(text).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }

  function paint(state) {
    var messages = (state && state.messages) || []
    var key = sid + '|' + messages.length + '|' + (messages.length ? messages[messages.length - 1].text.length : 0)
    if (key === lastKey) return
    lastKey = key
    if (!messages.length) {
      elLog.innerHTML = '<div class="empty">' + esc(state && state.ok === false ? (state.error || '读不到消息') : '还没有消息，说点什么吧') + '</div>'
      return
    }
    var nearBottom = elLog.scrollHeight - elLog.scrollTop - elLog.clientHeight < 80
    elLog.innerHTML = messages.map(function (one) {
      return '<div class="row ' + (one.role === 'user' ? 'user' : 'assistant') + '"><div class="bubble">' + esc(one.text) + '</div></div>'
    }).join('')
    if (nearBottom) elLog.scrollTop = elLog.scrollHeight
  }

  function mark(state) {
    var bad = state && state.ok === false
    elDot.className = bad ? 'bad' : state && state.running ? 'busy' : ''
    if (state && state.label) elTitle.textContent = state.label
    elSid.textContent = sid ? sid.replace(/^session-/, '').slice(0, 8) : '无会话'
    if (bad && state.error) elTitle.textContent = state.error
  }

  function load() {
    if (!sid) { mark({ ok: false, error: '这个窗口没带会话' }); return }
    fetch(BASE + '/api/state?session=' + encodeURIComponent(sid), { headers: { accept: 'application/json' } })
      .then(function (res) { return res.json() })
      .then(function (state) { mark(state); paint(state); timer = setTimeout(load, document.hidden ? 4000 : POLL) })
      .catch(function () { elDot.className = 'bad'; timer = setTimeout(load, 3000) })
  }

  var timer = null

  function submit() {
    var text = elInput.value.trim()
    if (!text || sending || !sid) return
    sending = true
    elSend.disabled = true
    fetch(BASE + '/api/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sid, text: text }),
    })
      .then(function (res) { return res.json() })
      .then(function (body) {
        if (body && body.ok) { elInput.value = ''; lastKey = ''; load() }
        else { elTitle.textContent = (body && body.error) || '发送失败' }
      })
      .catch(function () { elTitle.textContent = '发送失败' })
      .then(function () { sending = false; elSend.disabled = false; elInput.focus() })
  }

  elSend.addEventListener('click', submit)
  elInput.addEventListener('keydown', function (event) {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit() }
  })
  elInput.addEventListener('input', function () {
    elInput.style.height = 'auto'
    elInput.style.height = Math.min(120, elInput.scrollHeight) + 'px'
  })
  load()
})();
</script>
</body>
</html>`
}

/* ---------------------------------------------------------------- 路由 */

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
  })
  res.end(html)
}

/** 路径里的会话：`/capyclaw/chatbox/s/<会话>/…`。 */
function sessionFromPath(pathname) {
  const text = String(pathname || '')
  const hit = text.match(/\/s\/([^/]+)/)
  return hit ? decodeURIComponent(hit[1]) : ''
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        chunks.length = 0
        req.destroy()
        resolve('')
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(''))
  })
}

export function apply(ctx) {
  const webServer = ctx && ctx.webServer
  if (!webServer || typeof webServer.register !== 'function') return

  const origin = typeof webServer.getOrigin === 'function' ? String(webServer.getOrigin() || '') : ''
  const pageUrl = origin ? `${origin.replace(/\/+$/, '')}${PREFIX}/` : ''

  /* 台账里记一笔，右下角浮标才把它当「这个工作区现在有的界面」列出来。
   * 冒烟脚本用临时端口跑同一份 apply，不许它把台账里的地址改到死端口上去。 */
  if (pageUrl && !process.env.CHATBOX_NO_LEDGER) {
    import('@capyclaw/portal')
      .then((portal) => {
        if (portal && typeof portal.recordActivity === 'function') {
          portal.recordActivity({ id: ACTIVITY_ID, title: ACTIVITY_TITLE, url: pageUrl })
        }
      })
      .catch(() => {
        /* 没有 portal 就没有浮标条目，窗口本身照样能开 */
      })
  }

  const apiState = async (req, res) => {
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
    const sid = url.searchParams.get('session') || sessionFromPath(url.pathname)
    try {
      sendJson(res, 200, await readState(ctx, sid))
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String((error && error.message) || error), sessionId: sid })
    }
  }

  const apiSend = async (req, res) => {
    if (String(req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    let payload = null
    try {
      payload = JSON.parse((await readBody(req)) || '{}')
    } catch {
      return sendJson(res, 400, { ok: false, error: '不是合法 JSON' })
    }
    const sid = String((payload && payload.sessionId) || '') || sessionFromPath(String(req.url || ''))
    try {
      const result = await sendMessage(ctx, sid, payload && payload.text)
      sendJson(res, 200, { ok: true, sessionId: sid, ...result })
    } catch (error) {
      const reason = String((error && error.message) || error)
      sendJson(res, 200, { ok: false, error: `发不出去：${reason}`, sessionId: sid })
    }
  }

  const page = (req, res) => sendHtml(res, pageHtml())

  const offState = webServer.register({ kind: 'exact', path: `${PREFIX}/api/state`, handler: apiState })
  const offSend = webServer.register({ kind: 'exact', path: `${PREFIX}/api/send`, handler: apiSend })
  const offRoot = webServer.register({ kind: 'exact', path: PREFIX, handler: (req, res) => {
    res.writeHead(302, { location: `${PREFIX}/` })
    res.end()
  } })
  /* 前缀表按 `${path}/` 匹配（dsh-host-webserver 的规则），所以这里不带尾斜杠。 */
  const offPage = webServer.register({ kind: 'prefix', path: PREFIX, handler: page })

  ctx.effect(() => () => {
    for (const dispose of [offState, offSend, offRoot, offPage]) {
      try {
        dispose()
      } catch {
        /* 卸载期重复释放忽略 */
      }
    }
  })

  globalThis.__CAPYCLAW_CHATBOX__ = {
    prefix: PREFIX,
    pageUrl,
    state: (sid) => readState(ctx, sid),
    send: (sid, text) => sendMessage(ctx, sid, text),
  }
}

export const __chatboxInternals = {
  PREFIX,
  contentText,
  toBubble,
  bubblesFromEvents,
  sessionFromPath,
  readState,
  sendMessage,
  pageHtml,
  shortSession,
}
