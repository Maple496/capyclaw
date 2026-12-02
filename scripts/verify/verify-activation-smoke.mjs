/* 激活冒烟（不重启 DSH）：真实 toolHost/serviceHost/会话状态 + 假 webServer/tools/DSH 服务，
 * 走一遍剥壳后的 capyclaw 宿主 apply()（2026-11-25：仅顶栏标签真源，无工具/描述符/呈现面），验证：
 * 0 工具注册、0 listSurfaces 投影、4 条 session-tabs exact 端点、state 端点返回 {ids,rev}、
 * portal-hud surfaceRows 不再出现 capyclaw/conductor 卡片。
 * 跑法：node scripts/verify/verify-activation-smoke.mjs */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { openSessionState } from '@capyclaw/plugin-kit/store/session-state'
import { apply as capyclawApply } from '../../layers/l3-suites/capyclaw/workbench/lib/host.mjs'

const require = createRequire(import.meta.url)
const hud = require('../../layers/l4-shell/capyclaw-portal-hud/index.js')

const toolHost = createToolHost()
const serviceHost = createServiceHost()
const workStore = openSessionState({ dir: mkdtempSync(join(tmpdir(), 'smoke-state-')) })
const registeredTools = []
const routes = new Map()
const services = {
  toolHost, serviceHost, workStore,
  webServer: {
    register: (spec) => {
      const key = `${spec.kind}:${spec.path}`
      if (routes.has(key)) throw new Error(`路由冲突 ${key}`)
      routes.set(key, spec.handler)
      return () => routes.delete(key)
    },
    getOrigin: () => 'http://127.0.0.1:14502', port: 14502,
  },
  tools: { register: (t) => { registeredTools.push(t.name); return () => {} } },
  sessionController: { create: async () => ({ sessionId: 's-smoke' }), prompt: async () => ({ accepted: true }), cancel: async () => {} },
  sessionQuery: { listSessions: async () => [], readSession: async () => ({ events: [] }) },
  settings: { describe: async () => ({}), update: async () => ({ ok: true }) },
  portal: { recordActivity: () => {} },
}
/* 真实 DSH 里 ctx.tools 原生在 ctx 上（host.mjs 直接查 ctx.tools?.register），服务走 reflect。 */
const ctx = { reflect: { get: (name) => services[name] }, tools: services.tools, logger: { warn: (...a) => console.warn('[warn]', ...a), info: () => {} } }

const disposers = []
disposers.push(await capyclawApply(ctx, {}))

/* 剥壳后：不注册任何工具/描述符/呈现面 */
const surfaces = toolHost.listSurfaces()
console.log('registered tools:', registeredTools.length)
console.log('surfaces:', surfaces.length)
if (registeredTools.length !== 0) throw new Error('剥壳后 capyclaw 不应注册任何工具')
if (surfaces.length !== 0) throw new Error('剥壳后 capyclaw 不应有呈现面（选择墙卡片来源之一）')

/* 顶栏标签基础设施必须在：4 条 exact 端点，无 /capyclaw/capyclaw 前缀 */
for (const action of ['state', 'admit', 'close', 'move']) {
  if (!routes.has(`exact:/capyclaw/session-tabs/${action}`)) throw new Error(`缺少标签端点 ${action}`)
}
for (const key of routes.keys()) {
  if (key.includes('/capyclaw/capyclaw')) throw new Error(`剥壳后不应再挂子会话前缀：${key}`)
}
/* state 端点真行为：GET 返回 {ids,rev} 只读投影 */
{
  let code = 0; let body = null
  const res = { writeHead: (c) => { code = c }, end: (t) => { body = JSON.parse(t) } }
  await routes.get('exact:/capyclaw/session-tabs/state')({ method: 'GET' }, res)
  if (code !== 200 || !Array.isArray(body.ids) || typeof body.rev !== 'number') throw new Error('state 端点未返回 {ids,rev}')
}

/* portal-hud：注册表为唯一成员来源；capyclaw/conductor 均不得再上墙 */
const internals = hud.__hudInternals || hud.default?.__hudInternals
if (!internals) throw new Error('portal-hud 无 __hudInternals')
internals.setToolHost(toolHost)
internals.setProbe(async () => ({ alive: true }))
internals.setDescribe(async () => null)
const rows = await internals.surfaceRows()
console.log('hud rows:', rows.map((r) => `${r.id}@${r.path}`).join(' | ') || '(空)')
if (rows.some((r) => String(r.path).startsWith('/capyclaw/capyclaw'))) throw new Error('选择墙仍出现 capyclaw 子会话卡片')
if (rows.some((r) => String(r.path).startsWith('/capyclaw/conductor'))) throw new Error('选择墙仍出现 conductor 卡片')

for (const d of disposers.reverse()) if (typeof d === 'function') await d()
workStore.close()
console.log('ACTIVATION-SMOKE PASS')
