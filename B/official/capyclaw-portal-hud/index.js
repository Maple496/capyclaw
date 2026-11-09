/**
 * @capyclaw/portal-hud —— 宿主半。
 *
 * 职责很小：把「基建监听到的端口活动」变成三个 HTTP 接口，供浏览器里的浮动图标用。
 *
 *   GET  /__portal_hud__/state   → 台账快照（最近端口 + 每个端口的操作次数 + 总计）
 *   POST /__portal_hud__/open    → { id } 打开/复用该端口的窗口（同一 URL 只一扇）
 *   POST /__portal_hud__/close   → { id } 收起该端口的窗口
 *   POST /__portal_hud__/clear   → 清空计数
 *
 * 数据来源是 `@capyclaw/portal` 的台账（`$DSH_HOME/portal-ledger.json`）：
 * MCP 桥每转发一次工具调用记一笔，service-broker 拉起服务时也记一笔。
 * 窗口本身仍由 `@capyclaw/portal` 托管（Edge app 窗口 + Win32 置顶/几何）。
 *
 * 边界：这里不开窗、不管端口、不管进程；只做「读台账 + 转发一次开窗请求」。
 */

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'portal-hud'
export const inject = ['webServer']

const PREFIX = '/__portal_hud__'
const HOME = String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')

/** 服务注册表：broker / MCP 桥每次拉起服务都会写它，是「这个 id 现在在哪个端口」的当前事实。 */
function readRegistry() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(HOME, 'services.json'), 'utf8'))
    const services = parsed && typeof parsed.services === 'object' && parsed.services ? parsed.services : parsed
    return services && typeof services === 'object' ? services : {}
  } catch {
    return {}
  }
}

function registryUrl(id) {
  const entry = readRegistry()[String(id || '')]
  if (!entry || String(entry.state || '') === 'stopped') return ''
  const url = String(entry.url || '').trim()
  return url ? url.replace(/\/+$/, '') : ''
}

/**
 * 开窗前先确认「这个端口真的在服务」。
 *
 * 用户的坑：台账里记的是 `127.0.0.1:13209`，可那个 relay 实例后来被重启成了 `:8608`，
 * 点旧端口就是「给的端口是错的，打不开」。所以这里优先用注册表里的当前地址，
 * 并且两个候选都要过 `/healthz` 才开窗；一个都不通就明确报错，不把死端口画成窗口。
 */
function probeHealth(base, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const target = `${String(base).replace(/\/+$/, '')}/healthz`
    const req = http.get(target, { timeout: timeoutMs }, (res) => {
      res.resume()
      resolve(Number(res.statusCode) >= 200 && Number(res.statusCode) < 500)
    })
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.on('error', () => resolve(false))
  })
}

async function resolveTarget(entry) {
  const ledgerUrl = String(entry.url || '').replace(/\/+$/, '')
  const liveUrl = registryUrl(entry.id)
  const candidates = []
  if (liveUrl) candidates.push(liveUrl)
  if (ledgerUrl && ledgerUrl !== liveUrl) candidates.push(ledgerUrl)
  for (const url of candidates) {
    if (await probeHealth(url)) return { url, live: url === liveUrl }
  }
  if (candidates.length) {
    const error = new Error(`端口没在服务：${candidates.join(' / ')}（服务可能已重启；调一次工具或稍后重试）`)
    error.status = 502
    throw error
  }
  return { url: ledgerUrl, live: false }
}

function readdirSafe(dir) {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

/**
 * `@capyclaw/portal` 是纯库包，没进 npm，也不在 profile 的顶层依赖里：
 * 它被 vendor 在各套件 / core 的 `node_modules` 下。这里按「裸名 → profile 内
 * 各套件 → dsh-drop-plugins 快照」的顺序找第一份能 import 的。
 */
function portalCandidates() {
  const list = ['@capyclaw/portal']
  const file = (...base) => pathToFileURL(path.join(...base, 'node_modules', '@capyclaw', 'portal', 'lib', 'index.mjs')).href
  for (const profile of readdirSafe(path.join(HOME, 'profiles'))) {
    for (const suite of ['core', 'ppt-suite', 'canvas-suite', 'browser-suite']) {
      list.push(file(path.join(HOME, 'profiles', profile, 'node_modules', '@capyclaw', suite)))
    }
  }
  const drop = String(process.env.LOCALAPPDATA || '').trim()
  if (drop) {
    for (const snapshot of readdirSafe(path.join(drop, 'dsh-drop-plugins'))) {
      list.push(file(path.join(drop, 'dsh-drop-plugins', snapshot)))
    }
  }
  return list
}

let portalModule = null
let portalError = null

async function loadPortal(fresh = false) {
  if (portalModule && !fresh) return portalModule
  let lastError = null
  for (const candidate of portalCandidates()) {
    try {
      /* `fresh` re-imports with a cache-busting query: ESM caches by URL, so this is the
       * only way to pick up a package that was reinstalled while the harness was running. */
      portalModule = await import(fresh ? `${candidate}?v=${Date.now()}` : candidate)
      portalError = null
      return portalModule
    } catch (error) {
      lastError = error
    }
  }
  portalError = lastError
  throw new Error(`找不到可用的 @capyclaw/portal：${lastError?.message || '没有候选路径'}`)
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

async function readJson(req, limit = 64 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      const error = new Error('请求体过大')
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    const error = new Error('请求体不是合法 JSON')
    error.status = 400
    throw error
  }
}

/* 宿主半的对外源（apply 时从 webServer 取），用于把「同源」判死而不是「任意 localhost 端口」。 */
let hudOrigin = ''

const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i

/**
 * 写接口的同源判定（`/state` 是只读，不设门槛）：
 *  - 带了 Origin：必须是我们自己的源（`webServer.getOrigin()`，取不到时退化为 loopback）；
 *  - 没带 Origin：只接受 `content-type: application/json`。浏览器跨站表单发不出这个
 *    content-type，而带它的跨站 fetch 会先发预检，我们不应答 CORS ⇒ 依旧打不进来。
 * 缺 Origin 的 `<img src=…/clear>` 因此被挡住。
 */
function sameOrigin(req, { write }) {
  const origin = String(req.headers.origin || '')
  if (origin) {
    if (hudOrigin && origin === hudOrigin) return true
    return LOOPBACK_ORIGIN.test(origin)
  }
  if (!write) return true
  const type = String(req.headers['content-type'] || '').toLowerCase()
  return type.startsWith('application/json')
}

function methodAllowed(req, allowed) {
  return allowed.includes(String(req.method || '').toUpperCase())
}

async function handleState(req, res) {
  if (!methodAllowed(req, ['GET', 'HEAD'])) return send(res, 405, { ok: false, error: '只接受 GET' })
  try {
    const portal = await loadPortal()
    const ledger = portal.readLedger()
    send(res, 200, {
      ok: true,
      updatedAt: ledger.updatedAt,
      total: ledger.total,
      ports: ledger.ports.map((one) => ({
        id: one.id,
        title: one.title,
        url: one.url,
        port: one.port,
        count: one.count,
        lastAt: one.lastAt,
        /* 面板上「这个端口现在还能不能开」的线索：注册表里该 id 的当前地址。 */
        liveUrl: registryUrl(one.id),
      })),
    })
  } catch (error) {
    /* 真出错就别伪装成"还没有端口活动"：503 + 明确原因，客户端据此显示错误而不是空态。 */
    send(res, 503, {
      ok: false,
      error: String(error?.message || error),
      total: 0,
      ports: [],
    })
  }
}

function pickEntry(ledger, id) {
  const key = String(id || '')
  if (!key) return null
  return ledger.ports.find((one) => one.id === key || one.url === key) || null
}

async function handleOpen(req, res) {
  if (!methodAllowed(req, ['POST'])) return send(res, 405, { ok: false, error: '只接受 POST' })
  if (!sameOrigin(req, { write: true })) return send(res, 403, { ok: false, error: '跨源写入被拒绝' })
  let body
  try {
    body = await readJson(req)
  } catch (error) {
    return send(res, error.status || 400, { ok: false, error: String(error.message || error) })
  }
  try {
    const result = await openOnce(body)
    return send(res, 200, result)
  } catch (error) {
    /* 4xx 是业务判定（台账里没这个端口、请求不合法），重试也不会变。
     * 只有模块级失败（旧 portal 实例钉死、安装后未重载）才值得丢掉缓存重来。 */
    if (error?.status) {
      return send(res, error.status, { ok: false, error: String(error.message || error) })
    }
    /* A portal module that was imported at boot keeps its own agent instance; after the
     * agent has been replaced (upgrade, crash) that instance is stuck and every call fails.
     * Dropping the cache and re-resolving means "install the new package" is enough - the
     * next click picks up the current code instead of demanding a Harness restart. */
    portalModule = null
    try {
      const result = await openOnce(body, true)
      return send(res, 200, result)
    } catch (retryError) {
      const status = retryError?.status || 500
      return send(res, status, {
        ok: false,
        error: String(retryError?.message || retryError),
        firstError: String(error?.message || error),
      })
    }
  }
}

async function openOnce(body, fresh = false) {
  const portal = await loadPortal(fresh)
  const entry = pickEntry(portal.readLedger(), body.id || body.url)
  if (!entry) {
    const error = new Error('台账里没有这个端口')
    error.status = 404
    throw error
  }
  /* 台账里的端口是「上次被操作时」的端口；服务重启会换端口，这里以注册表为准并探活。 */
  const target = await resolveTarget(entry)
  const result = await portal.openServiceWindow({
    id: entry.id || entry.url,
    url: target.url,
    window: entry.window || undefined,
  })
  return {
    ok: !result?.skipped,
    skipped: result?.skipped || '',
    hwnd: result?.hwnd || null,
    reused: !!result?.reused,
    activated: !!result?.activated,
    url: target.url,
    repointed: target.url !== String(entry.url || '').replace(/\/+$/, ''),
  }
}

async function handleClose(req, res) {
  if (!methodAllowed(req, ['POST'])) return send(res, 405, { ok: false, error: '只接受 POST' })
  if (!sameOrigin(req, { write: true })) return send(res, 403, { ok: false, error: '跨源写入被拒绝' })
  let body
  try {
    body = await readJson(req)
  } catch (error) {
    return send(res, error.status || 400, { ok: false, error: String(error.message || error) })
  }
  try {
    const portal = await loadPortal()
    const entry = pickEntry(portal.readLedger(), body.id || body.url)
    const key = entry?.id || entry?.url || String(body.id || '')
    if (!key) return send(res, 400, { ok: false, error: '缺少 id' })
    await portal.closeServiceWindow(key)
    return send(res, 200, { ok: true })
  } catch (error) {
    return send(res, 500, { ok: false, error: String(error?.message || error) })
  }
}

async function handleClear(req, res) {
  if (!methodAllowed(req, ['POST'])) return send(res, 405, { ok: false, error: '只接受 POST' })
  if (!sameOrigin(req, { write: true })) return send(res, 403, { ok: false, error: '跨源写入被拒绝' })
  try {
    const portal = await loadPortal()
    portal.resetLedger()
    return send(res, 200, { ok: true })
  } catch (error) {
    return send(res, 500, { ok: false, error: String(error?.message || error) })
  }
}

export function apply(ctx) {
  try {
    hudOrigin = String(ctx.webServer.getOrigin?.() || '')
  } catch {
    hudOrigin = ''
  }
  const routes = [
    { path: `${PREFIX}/state`, handler: handleState },
    { path: `${PREFIX}/open`, handler: handleOpen },
    { path: `${PREFIX}/close`, handler: handleClose },
    { path: `${PREFIX}/clear`, handler: handleClear },
  ]
  const disposers = routes.map((one) => ctx.webServer.register({ kind: 'exact', path: one.path, handler: one.handler }))
  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* 卸载期重复释放忽略 */
      }
    }
  })
  /* 诊断出口：控制台里 `__DSH_PORTAL_HUD__` 能看到宿主半状态。 */
  globalThis.__DSH_PORTAL_HUD__ = {
    prefix: PREFIX,
    origin: hudOrigin,
    ledger: path.join(HOME, 'portal-ledger.json'),
    registry: path.join(HOME, 'services.json'),
    candidates: () => portalCandidates(),
    error: () => (portalError ? String(portalError.message || portalError) : ''),
    loaded: () => !!portalModule,
  }
}

/* 测试用：验证「台账端口已死 → 用注册表里的当前端口」这条判定链，不必真的开窗。 */
export const __hudInternals = {
  PREFIX,
  readRegistry,
  registryUrl,
  probeHealth,
  resolveTarget,
}
