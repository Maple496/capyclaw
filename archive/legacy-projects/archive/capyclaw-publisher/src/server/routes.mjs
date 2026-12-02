/**
 * 拖拽发布的同源 HTTP 面（挂在 DSH 自带 webServer 上，和插件页同源）。
 *
 *   GET  /publisher-drop/health   探活 + npm 身份 + 最近发布
 *   POST /publisher-drop/prepare  上传压缩包 → 解包 → 版本规划 + 预检结果
 *   POST /publisher-drop/publish  对 prepare 得到的 token 真发布（不可撤销）
 *   POST /publisher-drop/discard  放弃一次预检（回收 staging）
 *
 * 路由只做「读写 HTTP + 管句柄」，发布逻辑全在 drop.mjs；token 是唯一句柄，
 * 浏览器永远拿不到本机路径，也就无法让宿主对任意目录执行 npm publish。
 */
import crypto from 'node:crypto'

import {
  MAX_ARCHIVE_BYTES, cleanupStage, npmRun, prepareUpload, previewStage, publishStage, sweepOrphans,
} from './drop.mjs'

const ROUTE_PREFIX = '/publisher-drop'
const MAX_JSON_BYTES = 64 * 1024
const STAGE_TTL_MS = 2 * 60 * 60 * 1000
const MAX_STAGES = 16
const RECENT_LIMIT = 8
const WHOAMI_TTL_MS = 60 * 1000
const WHOAMI_HINT = 'npm whoami 失败——在宿主机 npm login，或设置 NODE_AUTH_TOKEN'

/**
 * 建一套路由处理器；每次插件挂载一份独立状态（staging 句柄 / 最近发布 / 发布锁）。
 * npm 调用全部异步：npm 一慢，卡住的只能这一个请求，不会把宿主事件循环钉住。
 * `npm` / `whoami` 可注入，测试里用假实现代替真实 registry。
 */
export function createRoutes({ webServer, log, packageVersion = '', npm = npmRun, whoami = null, publishedTtlMs }) {
  /** previewStage 的版本缓存时长；测试传 0 关掉缓存，生产用默认 15s。 */
  const cacheOpts = publishedTtlMs === undefined ? {} : { cacheTtlMs: publishedTtlMs };
  const stages = new Map()
  const recent = []
  let publishing = false

  /* whoami 带 60s 缓存：插件页每次切回都会探活，不能每次都真跑一遍 npm。 */
  let whoamiCache = null
  let whoamiAt = 0
  let whoamiPending = null
  const probeWhoami = () => {
    if (whoamiCache && Date.now() - whoamiAt < WHOAMI_TTL_MS) return whoamiCache
    if (whoamiPending) return whoamiPending
    const run = whoami || (async () => {
      const result = await npm(['whoami'], { timeout: 15000 })
      if (result.status !== 0) return { ok: false, hint: WHOAMI_HINT }
      const user = String(result.stdout || '').trim()
      return user ? { ok: true, user } : { ok: false, hint: WHOAMI_HINT }
    })
    whoamiPending = Promise.resolve(run())
      .then((value) => {
        whoamiCache = value
        whoamiAt = Date.now()
        return value
      })
      .catch(() => ({ ok: false, hint: WHOAMI_HINT }))
      .finally(() => { whoamiPending = null })
    return whoamiPending
  }

  const remember = (entry) => {
    recent.unshift(entry)
    if (recent.length > RECENT_LIMIT) recent.length = RECENT_LIMIT
  }

  const sweep = () => {
    const cutoff = Date.now() - STAGE_TTL_MS
    for (const [token, entry] of stages) {
      if (entry.createdAt < cutoff) {
        stages.delete(token)
        cleanupStage(entry.stage)
      }
    }
  }

  /* 内存里没记录、磁盘上却留下的 staging（崩溃/重启后的残骸）由这里兜底清掉。 */
  const sweepDisk = () => {
    const keep = new Set()
    for (const entry of stages.values()) {
      const base = entry.stage?.base
      if (base) keep.add(base)
    }
    return sweepOrphans(keep, STAGE_TTL_MS)
  }

  /* 拖拽多次却一直不发布时，最多留 MAX_STAGES 份解包结果，超出的丢最旧的。 */
  const trimStages = () => {
    if (stages.size < MAX_STAGES) return
    const ordered = [...stages.values()].sort((a, b) => a.createdAt - b.createdAt)
    for (const entry of ordered.slice(0, stages.size - MAX_STAGES + 1)) {
      stages.delete(entry.token)
      cleanupStage(entry.stage)
    }
  }

  /* 任何一个处理器抛错都不该变成「请求挂着不回」或未处理拒绝：统一回 500 JSON。 */
  const guard = (handler) => async (req, res) => {
    try {
      await handler(req, res)
    } catch (error) {
      log?.warn?.(`[publisher] 路由异常：${messageOf(error)}`)
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal', message: messageOf(error) })
      else res.end()
    }
  }

  return {
    handlers: {
    health: guard(async (req, res) => {
      if (!allow(webServer, req, res, 'GET')) return
      sweep()
      const who = await probeWhoami()
      const orphans = await sweepDisk().catch(() => 0)
      sendJson(res, 200, {
        ok: true,
        contractVersion: '1.0.0',
        packageVersion,
        /* 客户端据此判断宿主是否支持预演：页面可能比宿主新（刷新过浏览器但没重启 DSH）。 */
        features: ['dry-run', 'orphan-sweep'],
        npm: who.ok ? { ok: true, user: who.user } : { ok: false, hint: who.hint },
        pending: stages.size,
        orphans,
        recent,
      })
    }),

    prepare: guard(async (req, res) => {
      if (!allow(webServer, req, res, 'POST')) return
      /* 每次上传顺带回收过期 staging：用户可能拖进来就关掉页面，从不 discard。 */
      sweep()
      await sweepDisk().catch(() => 0)
      if (publishing) {
        sendJson(res, 200, { ok: false, error: 'busy', message: '上一次发布还没结束，请稍等。' })
        return
      }
      try {
        const buffer = await readBody(req, MAX_ARCHIVE_BYTES)
        if (buffer.length === 0) {
          sendJson(res, 200, { ok: false, error: 'empty', message: '上传的压缩包是空的。' })
          return
        }
        const token = crypto.randomUUID()
        const { stage, preview } = await prepareUpload({ token, buffer, filename: decodeFilename(req) }, { npm, ...cacheOpts })
        stage.token = token
        trimStages()
        stages.set(token, { token, stage, createdAt: Date.now() })
        if (!preview.ok) {
          stages.delete(token)
          cleanupStage(stage)
          sendJson(res, 200, preview)
          return
        }
        sendJson(res, 200, { ...preview, token })
      } catch (error) {
        if (error && error.code === 'too-large') {
          /* readBody 已经把请求排空，这里只负责把原因回给客户端。 */
          sendJson(res, 200, { ok: false, error: 'too-large', message: messageOf(error) })
          return
        }
        sendJson(res, 200, { ok: false, error: 'unpack-failed', message: messageOf(error) })
      }
    }),

    publish: guard(async (req, res) => {
      if (!allow(webServer, req, res, 'POST')) return
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        sendJson(res, 200, { ok: false, error: 'bad-request', message: messageOf(error) })
        return
      }
      if (publishing) {
        sendJson(res, 200, { ok: false, error: 'busy', message: '上一次发布还没结束，请稍等。' })
        return
      }
      const entry = stages.get(String(body.token || ''))
      if (!entry) {
        sendJson(res, 200, { ok: false, error: 'stage-missing', message: '这次预检已经过期，请重新把包拖进来。' })
        return
      }

      publishing = true
      try {
        const preview = await previewStage(entry.stage, { npm, ...cacheOpts })
        if (!preview.ok) {
          sendJson(res, 200, preview)
          return
        }
        if (preview.blocking.length > 0) {
          sendJson(res, 200, { ok: false, error: 'gate-failed', message: preview.blocking[0], blocking: preview.blocking })
          return
        }
        const version = typeof body.version === 'string' && body.version.trim() ? body.version.trim() : preview.plan.version
        const tag = typeof body.tag === 'string' && body.tag.trim() ? body.tag.trim() : 'latest'
        const dryRun = body.dryRun === true
        const result = await publishStage(entry.stage, { version, tag, dryRun, npm })
        const record = {
          name: preview.name,
          version,
          tag,
          ok: result.ok,
          dryRun,
          message: result.message || '',
          at: new Date().toISOString(),
          url: result.url || '',
          fresh: preview.plan.mode,
          from: preview.version,
        }
        remember(record)
        if (result.ok && !dryRun) {
          stages.delete(entry.token)
          cleanupStage(entry.stage)
        } else if (result.error === 'publish-failed') {
          /* npm 明确拒绝（版本已存在/权限/2FA）：staging 留着，改完再试。 */
          log?.warn?.(`[publisher] 拖拽发布失败 ${preview.name}@${version}：${result.message}`)
        }
        sendJson(res, 200, { ...result, name: preview.name, fromVersion: preview.version, mode: preview.plan.mode, latest: preview.latest, dryRun })
      } catch (error) {
        sendJson(res, 200, { ok: false, error: 'publish-failed', message: messageOf(error) })
      } finally {
        publishing = false
      }
    }),

    discard: guard(async (req, res) => {
      if (!allow(webServer, req, res, 'POST')) return
      let body
      try {
        body = await readJson(req)
      } catch {
        body = {}
      }
      const token = String(body.token || '')
      const entry = stages.get(token)
      if (entry) {
        stages.delete(token)
        cleanupStage(entry.stage)
      }
      sendJson(res, 200, { ok: true, discarded: Boolean(entry) })
    }),
    },

    /* 插件卸载时把没发出去的 staging 一并回收，别在 %LOCALAPPDATA% 里越堆越多。 */
    dispose: () => {
      for (const [token, entry] of stages) {
        stages.delete(token)
        cleanupStage(entry.stage)
      }
    },
  }
}

export { ROUTE_PREFIX }

/** 只允许本机页面调用：无 Origin（同源 GET / 服务端）或 loopback / 本 webServer 的 origin。 */
function allow(webServer, req, res, method) {
  if ((req.method || 'GET').toUpperCase() !== method) {
    sendJson(res, 405, { ok: false, error: 'method-not-allowed', message: `Use ${method}.` })
    return false
  }
  if (!isLocalCaller(webServer, req)) {
    sendJson(res, 403, { ok: false, error: 'forbidden', message: 'Only a local page may publish packages.' })
    return false
  }
  return true
}

function isLocalCaller(webServer, req) {
  const origin = req.headers.origin
  if (!origin) return true
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true
  try {
    return origin === webServer.getOrigin()
  } catch {
    return false
  }
}

function decodeFilename(req) {
  const raw = req.headers['x-dsh-filename']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (!value) return 'package.zip'
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

async function readBody(req, limit) {
  const chunks = []
  let total = 0
  let overflow = false
  /* 超限时继续把请求排空再报错：直接抛会被当成连接中断，客户端拿不到可读的原因。 */
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) {
      overflow = true
      continue
    }
    chunks.push(chunk)
  }
  if (overflow) {
    const error = new Error(`内容超过 ${Math.round(limit / 1024 / 1024)} MB 上限。`)
    error.code = 'too-large'
    throw error
  }
  return Buffer.concat(chunks)
}

async function readJson(req) {
  const buffer = await readBody(req, MAX_JSON_BYTES)
  if (buffer.length === 0) return {}
  return JSON.parse(buffer.toString('utf8'))
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  })
  res.end(body)
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
