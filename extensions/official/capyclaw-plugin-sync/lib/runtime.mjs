/**
 * plugin-sync 纯运行时：不接触 Cordis ctx。
 *
 * 开关走 os.plugins（Host 的 pluginManager 门面）；
 * HTTP 由 http-router 适配器挂载，本模块只提供 app.use 处理器。
 */
import { resolveConfig } from '@capyclaw/plugin-kit/config'

import { createSource } from './sources/index.mjs'
import { readActual, buildReport } from './report.mjs'
import { applyChanges } from './apply.mjs'
import { ManifestError, summarizeManifest } from './manifest.mjs'

const ROUTES = {
  report: '/report',
  apply: '/apply',
}

function isLoopback(req) {
  const address = req.socket?.remoteAddress || ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function sendJson(res, status, value) {
  const body = `${JSON.stringify(value, null, 2)}\n`
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    connection: 'close',
  })
  res.end(body)
}

async function readJsonBody(req, limit = 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error(`请求体过大（>${limit} 字节）`)
    chunks.push(chunk)
  }
  if (!size) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function createPluginSyncRuntime({ config = {}, os, log }) {
  const { value: cfg, issues } = resolveConfig(config, {
    envPrefix: 'DSH_SYNC',
    defaults: { sourceKind: 'local', sourcePath: '', sourceUrl: '', enableHttp: true, syncToken: '' },
    fields: {
      sourceKind: { env: 'SOURCE' },
      sourcePath: { env: 'PATH' },
      sourceUrl: { env: 'URL' },
      enableHttp: { env: 'HTTP', type: 'boolean' },
      syncToken: { env: 'TOKEN' },
    },
  })
  for (const issue of issues) log?.warn?.(`[plugin-sync] 配置: ${issue}`)

  /* 纯服务面：local 源不给 file 时不创建清单源——apply 通道照常工作。 */
  const serviceOnly = cfg.sourceKind === 'local' && !cfg.sourcePath
  const source = serviceOnly
    ? null
    : createSource({ kind: cfg.sourceKind, file: cfg.sourcePath, url: cfg.sourceUrl })
  if (serviceOnly) {
    log?.info?.('[plugin-sync] 未配置 sourcePath：纯服务面启动（apply 可用；report/summary 需要清单源）')
  }
  const noSource = () => {
    throw new ManifestError('未配置清单源（sourcePath 空）；apply 服务不受影响')
  }

  async function report({ versionProbe } = {}) {
    if (!source) return noSource()
    const desired = await source.describe()
    const actual = await readActual({ manager: os.plugins })
    return buildReport({ source, desired, actual, versionProbe })
  }

  async function applyChangesFromManifest({ changes, stopOnFailure = false } = {}) {
    return applyChanges({ changes, manager: os.plugins, stopOnFailure })
  }

  const service = {
    sourceId: source?.id ?? 'none',
    summary: async () => (source ? summarizeManifest(await source.describe()) : noSource()),
    report,
    apply: applyChangesFromManifest,
  }

  function guard(req) {
    if (!isLoopback(req)) return '仅允许回环访问'
    if (cfg.syncToken) {
      const header = req.headers['x-sync-token']
      if (header !== cfg.syncToken) return '缺少或错误的 x-sync-token'
    }
    return null
  }

  const handlers = {
    [ROUTES.report]: async (req, res) => {
      const denied = guard(req)
      if (denied) return sendJson(res, 403, { ok: false, error: denied })
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只用 GET' })
      try {
        sendJson(res, 200, { ok: true, report: await report() })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: { code: error.code || 'ERROR', message: error.message } })
      }
    },
    [ROUTES.apply]: async (req, res) => {
      const denied = guard(req)
      if (denied) return sendJson(res, 403, { ok: false, error: denied })
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只用 POST' })
      try {
        const body = await readJsonBody(req)
        const result = await applyChangesFromManifest({
          changes: body?.changes,
          stopOnFailure: body?.stopOnFailure === true,
        })
        sendJson(res, result.ok ? 200 : 409, result)
      } catch (error) {
        sendJson(res, 400, { ok: false, error: { code: error.code || 'ERROR', message: error.message } })
      }
    },
  }

  function mount(app) {
    if (!cfg.enableHttp) {
      log?.info?.('[plugin-sync] 已按配置关闭 HTTP 路由')
      return
    }
    for (const [path, handler] of Object.entries(handlers)) {
      app.use(async (req, res, url) => {
        if (url.pathname !== path) return false
        await handler(req, res)
        return true
      })
    }
    log?.info?.(`[plugin-sync] 就绪：source=${source?.id ?? 'none'} report=${ROUTES.report} apply=${ROUTES.apply}`)
  }

  return { service, mount }
}

export { ROUTES }
