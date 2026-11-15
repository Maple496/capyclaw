/**
 * @capyclaw/portal-hud —— 宿主半。
 *
 * 只做一件事：回答「这个工作区现在有哪些界面」，交给右下角浮标去列。
 *
 *   GET /__portal_hud__/state  →  { ok, updatedAt, sessions, surfaces }
 *
 * 两类行都只给**同源相对地址**，端口不进任何一行：
 *
 *   sessions  统一入口网关（`$DSH_HOME/gateway.json`）：每个会话一页
 *             `/s/<会话id>/`，外加它发布的每个产物 `/s/<会话id>/f|app/<名字>`。
 *   surfaces  同源工作台，例如 `/capyclaw/ppt/`：台账（`portal-ledger.json`）
 *             只用来认出「用户用过哪些工作台」，地址一律重新算成宿主源下的
 *             相对路径，并且**探一次才算数** —— 探不通的直接不出现，所以
 *             重启前的旧地址不会再被画成一扇点不开的窗口。
 *
 * 边界：不开系统窗口、不记调用次数、不写任何文件；只有 GET。
 */

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

export const name = 'portal-hud'
export const inject = ['webServer']

const PREFIX = '/__portal_hud__'
const HOME = String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
const GATEWAY_BASE = '/s'
/** 工作台探活结果缓存：`/state` 每 1.5s 轮询一次，不能每次都真打过去。 */
const SURFACE_TTL_MS = 15_000
const PROBE_TIMEOUT_MS = 1200

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** 统一入口的注册表：`{ entries: { [sid]: { label, updatedAt, items } } }`。 */
function readGateway() {
  const parsed = readJsonFile(path.join(HOME, 'gateway.json'), null)
  const entries = parsed && typeof parsed.entries === 'object' && parsed.entries ? parsed.entries : {}
  return entries && typeof entries === 'object' ? entries : {}
}

/**
 * 界面台账：只取「用户用过哪个工作台」，`url` 仅作线索，不当地址用。
 * 老版本记的 `count`（工具调用次数）在这里丢掉 —— 面板不再显示次数。
 */
function readLedger() {
  const parsed = readJsonFile(path.join(HOME, 'portal-ledger.json'), null)
  const list = parsed && Array.isArray(parsed.ports) ? parsed.ports : []
  return {
    updatedAt: String((parsed && parsed.updatedAt) || ''),
    entries: list
      .map((one) => ({
        id: String((one && one.id) || ''),
        title: String((one && one.title) || ''),
        url: String((one && one.url) || ''),
        lastAt: String((one && one.lastAt) || ''),
      }))
      .filter((one) => one.id || one.url),
  }
}

/* 宿主源在 apply 时拿到；懒取是为了 `getOrigin()` 之后才可用。 */
let getOrigin = () => ''

function origin() {
  try {
    return String(getOrigin() || '').replace(/\/+$/, '')
  } catch {
    return ''
  }
}

/**
 * 把一条地址收敛成「宿主源下的相对路径」；不同源就返回空串。
 * 目录式入口统一补尾斜杠：少了它，页面里的 `./app-v*.js` 会解析到上一级。
 */
function sameOriginPath(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  const base = origin()
  try {
    const url = new URL(text, base || 'http://127.0.0.1')
    if (!base || url.origin !== base) return ''
    return url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`
  } catch {
    return ''
  }
}

/**
 * 台账条目 → 同源工作台路径。
 *
 * 迁移前台账里是 `http://127.0.0.1:<独立端口>/`；现在工作台都挂在宿主源下
 * `/capyclaw/<名字>/`，所以不同源时按 id 去 `-workbench` 推出候选路径。
 */
function workbenchPath(entry) {
  const same = sameOriginPath(entry && entry.url)
  if (same) return same
  const slug = String((entry && entry.id) || '').replace(/-workbench$/i, '').trim().toLowerCase()
  return /^[a-z0-9][a-z0-9._-]*$/.test(slug) ? `/capyclaw/${slug}/` : ''
}

/** 探一次「这个相对路径在宿主源下还通不通」。 */
function probePath(pathname, timeoutMs = PROBE_TIMEOUT_MS) {
  const base = origin()
  if (!base || !pathname) return Promise.resolve(false)
  return new Promise((resolve) => {
    const req = http.get(`${base}${pathname}`, { timeout: timeoutMs }, (res) => {
      res.resume()
      const status = Number(res.statusCode)
      resolve(status >= 200 && status < 400)
    })
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.on('error', () => resolve(false))
  })
}

let probe = probePath
let surfaceCache = { at: 0, key: '', rows: [] }

/** 工作台行：候选先去重，再逐个探活；活的才留下。 */
async function surfaceRows() {
  const candidates = []
  for (const entry of readLedger().entries) {
    const target = workbenchPath(entry)
    if (!target) continue
    if (candidates.some((one) => one.path === target)) continue
    candidates.push({
      id: entry.id || target,
      title: entry.title || target,
      path: target,
      lastAt: entry.lastAt,
    })
  }
  const key = candidates.map((one) => one.path).join('|')
  if (key === surfaceCache.key && Date.now() - surfaceCache.at < SURFACE_TTL_MS) return surfaceCache.rows
  const rows = []
  for (const one of candidates) {
    if (await probe(one.path)) rows.push(one)
  }
  surfaceCache = { at: Date.now(), key, rows }
  return rows
}

/** `session-6624299d-89cb-...` → `6624299d`：面板上只留够认出人的一段。 */
function shortSession(sid) {
  const text = String(sid || '')
  const hit = text.match(/([0-9a-f]{8})-[0-9a-f]{4}/i)
  return hit ? hit[1] : text.slice(0, 8)
}

function encodePath(value) {
  return String(value)
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/')
}

/** 会话行：按 `updatedAt` 倒序，最近动过的那一页排第一并标 `current`。 */
function sessionRows(now = Date.now()) {
  const rows = []
  for (const [sid, entry] of Object.entries(readGateway())) {
    if (!sid) continue
    const items = entry && typeof entry.items === 'object' && entry.items ? entry.items : {}
    const list = []
    for (const [key, item] of Object.entries(items)) {
      const kind = String((item && item.kind) || 'static')
      const bucket = kind === 'upstream' ? 'app' : 'f'
      const segments = String(key).split('/')
      if (segments[0] !== bucket) continue
      const itemName = segments.slice(1).join('/')
      if (!itemName) continue
      const expiresAt = Number((item && item.expiresAt) || 0) || 0
      if (expiresAt && expiresAt <= now) continue
      list.push({
        id: `${sid}/${bucket}/${itemName}`,
        name: itemName,
        title: (item && item.label) || itemName,
        url: `${GATEWAY_BASE}/${encodeURIComponent(sid)}/${bucket}/${encodePath(itemName)}${kind === 'dir' ? '/' : ''}`,
        itemKind: kind === 'upstream' ? 'app' : kind === 'dir' ? 'dir' : 'file',
        lastAt: String((item && item.addedAt) || (entry && entry.updatedAt) || ''),
      })
    }
    rows.push({
      sessionId: sid,
      sessionShort: shortSession(sid),
      label: String((entry && entry.label) || ''),
      updatedAt: String((entry && entry.updatedAt) || ''),
      pageUrl: `${GATEWAY_BASE}/${encodeURIComponent(sid)}/`,
      itemCount: list.length,
      items: list,
    })
  }
  rows.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
  for (let index = 0; index < rows.length; index += 1) rows[index].current = index === 0
  return rows
}

function send(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function handleState(req, res) {
  const method = String(req.method || '').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return send(res, 405, { ok: false, error: '只接受 GET' })
  try {
    const sessions = sessionRows()
    const surfaces = await surfaceRows()
    const updatedAt = readLedger().updatedAt || (sessions[0] && sessions[0].updatedAt) || ''
    send(res, 200, { ok: true, updatedAt, sessions, surfaces })
  } catch (error) {
    /* 读盘出错就如实说，别伪装成「还没有界面」。 */
    send(res, 503, { ok: false, error: String((error && error.message) || error), sessions: [], surfaces: [] })
  }
}

/* 客户端自诊：页面里读到了什么（主题是「浮标到底知道不知道当前会话」），留最近 40 条。
   没有这口井，插件在别人的窗口里，报错只能靠用户截图来回猜。 */
const DIAG_LIMIT = 40
const diagRows = []

function readBody(req, limit) {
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

async function handleDiag(req, res) {
  const method = String(req.method || '').toUpperCase()
  if (method === 'GET' || method === 'HEAD') return send(res, 200, { ok: true, entries: diagRows })
  if (method !== 'POST') return send(res, 405, { ok: false, error: '只接受 GET/POST' })
  const text = await readBody(req, 32 * 1024)
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = { raw: text.slice(0, 400) }
  }
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    diagRows.push({ at: new Date().toISOString(), ...payload })
    while (diagRows.length > DIAG_LIMIT) diagRows.shift()
  }
  send(res, 200, { ok: true, count: diagRows.length })
}

export function apply(ctx) {
  getOrigin =
    ctx && ctx.webServer && typeof ctx.webServer.getOrigin === 'function'
      ? () => String(ctx.webServer.getOrigin() || '')
      : () => ''
  const dispose = ctx.webServer.register({ kind: 'exact', path: `${PREFIX}/state`, handler: handleState })
  const disposeDiag = ctx.webServer.register({ kind: 'exact', path: `${PREFIX}/diag`, handler: handleDiag })
  ctx.effect(() => () => {
    try {
      dispose()
    } catch {
      /* 卸载期重复释放忽略 */
    }
    try {
      disposeDiag()
    } catch {
      /* 同上 */
    }
  })
  /* 诊断出口：控制台里 `__DSH_PORTAL_HUD__` 能看到宿主半当前读到的行。 */
  globalThis.__DSH_PORTAL_HUD__ = {
    prefix: PREFIX,
    origin: () => origin(),
    gateway: path.join(HOME, 'gateway.json'),
    ledger: path.join(HOME, 'portal-ledger.json'),
    sessions: () => sessionRows(),
    surfaces: () => surfaceRows(),
  }
}

/* 测试用：探活可以注入（真探活只认宿主源）。 */
export const __hudInternals = {
  PREFIX,
  readGateway,
  readLedger,
  sessionRows,
  workbenchPath,
  sameOriginPath,
  probePath,
  surfaceRows,
  setProbe(next) {
    probe = typeof next === 'function' ? next : probePath
    surfaceCache = { at: 0, key: '', rows: [] }
  },
  resetCache() {
    surfaceCache = { at: 0, key: '', rows: [] }
  },
}
