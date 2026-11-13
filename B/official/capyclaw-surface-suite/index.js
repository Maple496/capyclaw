/**
 * @capyclaw/surface-suite —— 表面层：让「会话」和「工作台」变成同一种东西。
 *
 * 之前：会话是主窗口（dsh 自己管，有日志、有索引、有标题、有缓存），
 *       ppt / canvas 是副窗口（各自一个端口或前缀，没有存储、没有体系、浮标里单独一条）。
 * 现在：两者都登记成**表面**，共用一套身份、一套地址（同源 route）、一套存储
 *       （journal + state + 按代失效的缓存）。主窗/副窗只是**载体**——宿主大窗口与右下角浮窗，
 *       是前端把某个表面放在哪儿，后端不设主副、不排行。
 *
 *   GET  /capyclaw/surface/api/list[?refresh=1]  → { ok, surfaces: [...] }
 *   GET  /capyclaw/surface/api/get?id=           → { ok, surface }
 *   GET  /capyclaw/surface/api/state?id=         → 表面文档（对象）
 *   POST /capyclaw/surface/api/state  {id, patch}→ 浅合并，null 删键，写 journal 并推进 generation
 *   GET  /capyclaw/surface/api/cache?id=         → 当前代的投影缓存，过期返回 null
 *   POST /capyclaw/surface/api/touch  {id, geometry}
 *
 * 存储位置：`$DSH_HOME/surfaces/`（index.json / <id>.jsonl / <id>.state.json / cache/<id>.json）。
 * 会话自身的消息仍然存在 dsh 的会话日志里 —— 这里存的是「它作为一个窗口」的那部分状态。
 */

import path from 'node:path'

import { createSurfaceStore } from './lib/store.mjs'
import { createNativeStore } from './lib/native-store.mjs'
import { conversationSurfaces, homeOf, workbenchSurfaces } from './lib/adapters.mjs'

export const name = 'surface-suite'
export const inject = ['webServer']

const PREFIX = '/capyclaw/surface'
const REFRESH_MS = 5000

function service(ctx, key) {
  try {
    return ctx && typeof ctx.get === 'function' ? ctx.get(key) : undefined
  } catch {
    return undefined
  }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readBody(req, limit = 128 * 1024) {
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
  const home = homeOf()
  const root = path.join(home, 'surfaces')
  const stateService = service(ctx, 'state')
  /* 优先用 dsh 侧的 ctx.state（原子 JSON + journal + checkpoint + 恢复），没有才退回自带的存储。 */
  const store = stateService && typeof stateService.createFileBackend === 'function'
    ? createNativeStore({ state: stateService, root })
    : createSurfaceStore({ root })
  const origin = typeof webServer?.getOrigin === 'function' ? String(webServer.getOrigin() || '') : ''

  let lastRefresh = 0
  let refreshing = null

  /** 刷新目录：会话 + 工作台 → 同一批记录。store 保留每条的 role / geometry / generation。 */
  async function refresh(force = false) {
    if (!force && Date.now() - lastRefresh < REFRESH_MS) return store.snapshot()
    if (refreshing) return refreshing
    refreshing = (async () => {
      const [conversations, workbenches] = await Promise.all([
        conversationSurfaces({ sessionQuery: service(ctx, 'sessionQuery') }),
        Promise.resolve(workbenchSurfaces({ ledgerFile: path.join(home, 'portal-ledger.json'), origin })),
      ])
      const index = store.upsertAll([...conversations, ...workbenches])
      lastRefresh = Date.now()
      return { ...index, surfaces: Object.values(index.surfaces) }
    })().finally(() => {
      refreshing = null
    })
    return refreshing
  }

  const api = {
    prefix: PREFIX,
    /** 存储后端：native = 用 dsh 的 ctx.state；file = 自带兜底。 */
    backend: store.native ? 'state' : 'file',
    /** 给别的宿主插件用：登记一个表面（把自己的窗口塞进同一套体系）。 */
    register(record) {
      store.upsertAll([record])
      return store.get(String(record && record.id))
    },
    list: () => store.snapshot(),
    get: (id) => store.get(id),
    touch: (id, geometry) => store.touch(id, { geometry }),
    state: (id) => store.readState(id),
    patchState: (id, patch) => store.patchState(id, patch),
    cache: (id) => store.readCache(id),
    seedCache: (id, value) => store.writeCache(id, value),
    journal: (id) => store.readJournal(id),
    refresh,
  }

  try {
    if (ctx && typeof ctx.provide === 'function') ctx.provide('surface', api)
  } catch {
    /* 服务名被占也不耽误 HTTP 那一面 */
  }

  refresh(true).catch(() => {})
  const timer = setInterval(() => {
    refresh(true).catch(() => {})
  }, REFRESH_MS * 4)
  if (typeof timer.unref === 'function') timer.unref()

  const routes = []
  const register = (kind, pathname, handler) => routes.push(webServer.register({ kind, path: pathname, handler }))

  register('exact', `${PREFIX}/api/list`, async (req, res) => {
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
    const want = url.searchParams.get('refresh') === '1'
    try {
      const index = await refresh(want)
      sendJson(res, 200, {
        ok: true,
        prefix: PREFIX,
        backend: store.native ? 'state' : 'file',
        ...store.snapshot(),
        surfaceCount: Object.keys((index && index.surfaces) || {}).length,
      })    } catch (error) {
      sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
    }
  })

  register('exact', `${PREFIX}/api/get`, (req, res) => {
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
    const id = String(url.searchParams.get('id') || '')
    const surface = store.get(id)
    sendJson(res, surface ? 200 : 404, { ok: !!surface, surface })
  })

  register('exact', `${PREFIX}/api/touch`, async (req, res) => {
    if (String(req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    let payload = null
    try {
      payload = JSON.parse((await readBody(req)) || '{}')
    } catch {
      return sendJson(res, 400, { ok: false, error: '不是合法 JSON' })
    }
    const surface = store.touch(String(payload.id || ''), { geometry: payload.geometry })
    sendJson(res, surface ? 200 : 404, { ok: !!surface, surface })
  })

  const stateHandler = async (req, res) => {
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
    const id = String(url.searchParams.get('id') || '')
    if (String(req.method || 'GET').toUpperCase() !== 'POST') {
      if (!store.get(id)) return sendJson(res, 404, { ok: false, error: `没有这个表面：${id}` })
      return sendJson(res, 200, { ok: true, id, state: store.readState(id) })
    }
    let payload = null
    try {
      payload = JSON.parse((await readBody(req)) || '{}')
    } catch {
      return sendJson(res, 400, { ok: false, error: '不是合法 JSON' })
    }
    const target = String(payload.id || id)
    try {
      const state = store.patchState(target, payload.patch || {})
      sendJson(res, 200, { ok: true, id: target, state, generation: store.get(target)?.generation })
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
    }
  }
  register('exact', `${PREFIX}/api/state`, stateHandler)

  register('exact', `${PREFIX}/api/cache`, (req, res) => {    const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
    const id = String(url.searchParams.get('id') || '')
    const surface = store.get(id)
    if (!surface) return sendJson(res, 404, { ok: false, error: `没有这个表面：${id}` })
    const generation = url.searchParams.get('generation')
    const value = store.readCache(id, generation === null ? undefined : Number(generation))
    sendJson(res, 200, { ok: true, id, generation: surface.generation, hit: value !== null, value })
  })

  /* 流水：表面自己的操作历史，和会话日志一个用途（谁在什么时候把它换了位置、改了哪几个键）。 */
  register('exact', `${PREFIX}/api/journal`, (req, res) => {
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
    const id = String(url.searchParams.get('id') || '')
    if (!store.get(id)) return sendJson(res, 404, { ok: false, error: `没有这个表面：${id}` })
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 50)))
    const rows = store.readJournal(id, limit)
    sendJson(res, 200, { ok: true, id, count: rows.length, events: rows.slice(-limit) })
  })

  ctx.effect(() => () => {
    clearInterval(timer)
    for (const dispose of routes) {
      try {
        dispose()
      } catch {
        /* 卸载期重复释放忽略 */
      }
    }
  })

  globalThis.__CAPYCLAW_SURFACE__ = api
}

export const __surfaceInternals = { PREFIX, REFRESH_MS }
