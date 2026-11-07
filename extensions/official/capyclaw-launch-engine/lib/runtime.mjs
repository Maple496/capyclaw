/**
 * launch-engine 纯运行时：不接触 Cordis ctx。
 *
 * 开关走 os.plugins（Host 的 pluginManager 门面）；
 * 服务进程走 os.proc（Host 的 serviceBroker 门面）；
 * HTTP 由 http-router 适配器挂载，本模块只提供 app.use 处理器。
 */
import { existsSync } from 'node:fs'
import { resolveConfig } from '@capyclaw/plugin-kit/config'

import { createProfileRegistry, createRegistry, RegistryError } from './registry.mjs'
import { planActivation, planDeactivation } from './planner.mjs'
import { executePlan } from './executor.mjs'

const ROUTES = {
  capabilities: '/capabilities',
  status: '/status',
  resolve: '/resolve',
  activate: '/activate',
  deactivate: '/deactivate',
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

/** 用 os.plugins 实现 plugin-sync 的子集：bundle/entry 开关。 */
function createPluginSwitch(os) {
  return {
    async apply({ changes, stopOnFailure = false } = {}) {
      const results = []
      for (const change of changes) {
        try {
          const result = change.op === 'bundle'
            ? await os.plugins.setBundleEnabled(change.name, change.enabled)
            : await os.plugins.setPluginEnabled(change.entryId, change.enabled)
          const application = result?.application ?? 'unknown'
          const entry = {
            op: change.op,
            target: change.op === 'bundle' ? change.name : change.entryId,
            enabled: change.enabled,
            application,
            changed: result?.changed ?? null,
            warnings: result?.warnings ?? [],
            ok: application === 'applied',
          }
          if (result?.error) entry.error = result.error
          results.push(entry)
          if (!entry.ok && stopOnFailure) break
        } catch (error) {
          results.push({
            op: change.op,
            target: change.op === 'bundle' ? change.name : change.entryId,
            enabled: change.enabled,
            application: 'threw',
            ok: false,
            error: { code: error.code || 'ERROR', message: error.message },
          })
          if (stopOnFailure) break
        }
      }
      const failed = results.filter((entry) => entry.application === 'failed' || entry.application === 'threw').length
      const pending = results.filter((entry) => !entry.ok && entry.application !== 'failed' && entry.application !== 'threw').length
      return {
        ok: failed === 0 && pending === 0,
        applied: results.filter((entry) => entry.ok).length,
        pending,
        failed,
        results,
      }
    },
  }
}

export function createLaunchEngineRuntime({ config = {}, os, log }) {
  const { value: cfg, issues } = resolveConfig(config, {
    envPrefix: 'DSH_LE',
    defaults: {
      registryKind: 'inline', registryPath: '', registryUrl: '',
      enableHttp: true, engineToken: '', verifyTimeoutMs: 60000, pollMs: 500,
    },
    fields: {
      registryKind: { env: 'REGISTRY' },
      registryPath: { env: 'PATH' },
      registryUrl: { env: 'URL' },
      enableHttp: { env: 'HTTP', type: 'boolean' },
      engineToken: { env: 'TOKEN' },
      verifyTimeoutMs: { env: 'VERIFY_TIMEOUT', type: 'number' },
      pollMs: { env: 'POLL_MS', type: 'number' },
    },
  })
  for (const issue of issues) log?.warn?.(`[launch-engine] 配置: ${issue}`)

  let registry
  if (cfg.registryKind === 'profile') {
    const profileRegistry = createProfileRegistry({ file: cfg.registryPath || undefined })
    if (existsSync(profileRegistry.file)) {
      registry = profileRegistry
    } else {
      log?.warn?.(`[launch-engine] profile 注册表不存在: ${profileRegistry.file}（回退 inline；stack 型 profile 请显式用 inline/local 源）`)
      registry = createRegistry({ kind: 'inline', capabilities: config.capabilities })
    }
  } else {
    registry = createRegistry({
      kind: cfg.registryKind,
      file: cfg.registryPath,
      url: cfg.registryUrl,
      capabilities: config.capabilities,
    })
  }

  const pluginSync = createPluginSwitch(os)
  const manager = os.plugins
  const getBroker = () => (os.caps?.has?.('os.proc') ? os.proc : null)

  async function resolve(name) {
    const reg = await registry.describe()
    return planActivation(reg, String(name))
  }

  async function activate(name, { verify = true, force = false, timeoutMs, pollMs } = {}) {
    const reg = await registry.describe()
    const plan = planActivation(reg, String(name))
    return executePlan({ plan, pluginSync, getBroker, manager }, {
      verify, force,
      verifyTimeoutMs: timeoutMs ?? cfg.verifyTimeoutMs,
      pollMs: pollMs ?? cfg.pollMs,
    })
  }

  async function deactivate(name, { verify = true, force = false, timeoutMs, pollMs } = {}) {
    const reg = await registry.describe()
    const plan = planDeactivation(reg, String(name))
    return executePlan({ plan, pluginSync, getBroker, manager }, {
      verify, force,
      verifyTimeoutMs: timeoutMs ?? cfg.verifyTimeoutMs,
      pollMs: pollMs ?? cfg.pollMs,
    })
  }

  async function status() {
    const reg = await registry.describe()
    const [bundles, plugins] = await Promise.all([manager.listBundles(), manager.listPlugins()])
    const bundleState = new Map(bundles.map((b) => [b.name, b]))
    const entryState = new Map(plugins.map((p) => [p.entryId, p]))
    const capabilities = []
    for (const spec of Object.values(reg.capabilities)) {
      const bundleRows = spec.bundles.map((b) => {
        const actual = bundleState.get(b.name)
        return {
          name: b.name, desired: b.enabled,
          installed: Boolean(actual?.installed ?? actual),
          enabled: actual ? actual.enabled === true : null,
        }
      })
      const entryRows = spec.entries.map((e) => {
        const actual = entryState.get(e.entryId)
        return {
          entryId: e.entryId, desired: e.enabled,
          enabled: actual ? actual.enabled === true : null,
          fiberPhase: actual?.fiberPhase ?? null,
          active: actual?.enabled === true && actual?.fiberPhase === 'active',
        }
      })
      capabilities.push({
        name: spec.name,
        title: spec.title,
        requires: spec.requires,
        bundles: bundleRows,
        entries: entryRows,
        services: spec.services.map((s) => ({ id: s.id })),
        satisfied: bundleRows.every((b) => b.enabled === b.desired) && entryRows.every((e) => e.active === e.desired),
      })
    }
    return capabilities
  }

  const service = {
    registryId: registry.id,
    capabilities: async () => {
      const reg = await registry.describe()
      return Object.values(reg.capabilities).map((spec) => ({
        name: spec.name, title: spec.title, requires: spec.requires,
        bundles: spec.bundles.length, entries: spec.entries.length, services: spec.services.length,
      }))
    },
    resolve,
    activate,
    deactivate,
    status,
  }

  function guard(req) {
    if (!isLoopback(req)) return '仅允许回环访问'
    if (cfg.engineToken) {
      const header = req.headers['x-launch-token']
      if (header !== cfg.engineToken) return '缺少或错误的 x-launch-token'
    }
    return null
  }

  async function run(res, fn) {
    try {
      sendJson(res, 200, { ok: true, ...(await fn()) })
    } catch (error) {
      if (error instanceof RegistryError) {
        sendJson(res, error.code === 'UNKNOWN_CAPABILITY' ? 404 : 400, { ok: false, error: { code: error.code, message: error.message } })
      } else {
        sendJson(res, 500, { ok: false, error: { code: error.code || 'ERROR', message: error.message } })
      }
    }
  }

  const handlers = {
    [ROUTES.capabilities]: async (req, res) => {
      const denied = guard(req)
      if (denied) return sendJson(res, 403, { ok: false, error: denied })
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只用 GET' })
      return run(res, async () => ({ registry: registry.id, capabilities: await service.capabilities() }))
    },
    [ROUTES.status]: async (req, res) => {
      const denied = guard(req)
      if (denied) return sendJson(res, 403, { ok: false, error: denied })
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只用 GET' })
      return run(res, async () => ({ capabilities: await status() }))
    },
    [ROUTES.resolve]: async (req, res) => {
      const denied = guard(req)
      if (denied) return sendJson(res, 403, { ok: false, error: denied })
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只用 POST' })
      try {
        const body = await readJsonBody(req)
        if (!body?.capability) throw new RegistryError('缺少 capability 字段', 'INVALID_REQUEST')
        await run(res, async () => ({ plan: await resolve(body.capability) }))
      } catch (error) {
        sendJson(res, 400, { ok: false, error: { code: error.code || 'BAD_REQUEST', message: error.message } })
      }
    },
    [ROUTES.activate]: async (req, res) => {
      const denied = guard(req)
      if (denied) return sendJson(res, 403, { ok: false, error: denied })
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只用 POST' })
      try {
        const body = await readJsonBody(req)
        if (!body?.capability) throw new RegistryError('缺少 capability 字段', 'INVALID_REQUEST')
        await run(res, async () => ({
          result: await activate(body.capability, {
            verify: body.verify !== false,
            force: body.force === true,
            timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
          }),
        }))
      } catch (error) {
        sendJson(res, 400, { ok: false, error: { code: error.code || 'BAD_REQUEST', message: error.message } })
      }
    },
    [ROUTES.deactivate]: async (req, res) => {
      const denied = guard(req)
      if (denied) return sendJson(res, 403, { ok: false, error: denied })
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只用 POST' })
      try {
        const body = await readJsonBody(req)
        if (!body?.capability) throw new RegistryError('缺少 capability 字段', 'INVALID_REQUEST')
        await run(res, async () => ({
          result: await deactivate(body.capability, {
            verify: body.verify !== false,
            force: body.force === true,
            timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
          }),
        }))
      } catch (error) {
        sendJson(res, 400, { ok: false, error: { code: error.code || 'BAD_REQUEST', message: error.message } })
      }
    },
  }

  function mount(app) {
    if (!cfg.enableHttp) return
    for (const [path, handler] of Object.entries(handlers)) {
      app.use(async (req, res, url) => {
        if (url.pathname !== path) return false
        await handler(req, res)
        return true
      })
    }
    log?.info?.(
      `[launch-engine] 就绪：registry=${registry.id} capabilities=${ROUTES.capabilities} status=${ROUTES.status} resolve=${ROUTES.resolve} activate=${ROUTES.activate} deactivate=${ROUTES.deactivate}`,
    )
  }

  return { service, mount, registryId: registry.id }
}

export { RegistryError, ROUTES }
