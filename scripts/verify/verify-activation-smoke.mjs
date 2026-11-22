/* 激活冒烟（不重启 DSH）：真实 toolHost/serviceHost/workStore + 假 webServer/tools/DSH 服务，
 * 走一遍 capyclaw/conductor 宿主 apply()，验证：工具注册、描述符注册、listSurfaces 投影、
 * portal-hud surfaceRows 以注册表为唯一成员来源。跑法：node scripts/verify/verify-activation-smoke.mjs */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { createWorkStore } from '@capyclaw/work-store/src'
import { apply as capyclawApply } from '../../A/projects/capyclaw/workbench/lib/host.mjs'
import { apply as conductorApply } from '../../A/projects/conductor/workbench/lib/host.mjs'

const require = createRequire(import.meta.url)
const hud = require('../../B/official/capyclaw-portal-hud/index.js')

const toolHost = createToolHost()
const serviceHost = createServiceHost()
const workStore = createWorkStore({ dir: mkdtempSync(join(tmpdir(), 'smoke-works-')) })
const registeredTools = []
const services = {
  toolHost, serviceHost, workStore,
  webServer: { register: () => () => {}, getOrigin: () => 'http://127.0.0.1:14502', port: 14502 },
  tools: { register: (t) => { registeredTools.push(t.name); return () => {} } },
  sessionController: { create: async () => ({ sessionId: 's-smoke' }), prompt: async () => ({ accepted: true }), cancel: async () => {} },
  sessionQuery: { listSessions: async () => [], readSession: async () => ({ events: [] }) },
  settings: { describe: async () => ({}), update: async () => ({ ok: true }) },
  portal: { recordActivity: () => {} },
}
/* 真实 DSH 里 ctx.tools 原生在 ctx 上（host.mjs 直接查 ctx.tools?.register），服务走 reflect。 */
const ctx = { reflect: { get: (name) => services[name] }, tools: services.tools, logger: { warn: (...a) => console.warn('[warn]', ...a), info: () => {} } }

const disposers = []
disposers.push(await capyclawApply(ctx, { mountPath: '/capyclaw/capyclaw' }))
disposers.push(await conductorApply(ctx, { mountPath: '/capyclaw/conductor' }))

const surfaces = toolHost.listSurfaces()
console.log('registered tools:', registeredTools.length)
console.log('surfaces:', surfaces.map((s) => `${s.id}@${s.path}`).join(' | '))
if (registeredTools.length !== 13) throw new Error('期望 13 个工具（capyclaw 7 + conductor 6）')
if (!surfaces.some((s) => s.path === '/capyclaw/capyclaw/')) throw new Error('capyclaw 未上墙')
if (!surfaces.some((s) => s.path === '/capyclaw/conductor/')) throw new Error('conductor 未上墙')
if (toolHost.discoverCapabilities({ produces: 'session:subsession' }).length < 1) throw new Error('子会话能力不可发现')

/* portal-hud：注册表为唯一成员来源 */
const internals = hud.__hudInternals || hud.default?.__hudInternals
if (!internals) throw new Error('portal-hud 无 __hudInternals')
internals.setToolHost(toolHost)
internals.setProbe(async () => ({ alive: true }))
internals.setDescribe(async () => null)
const rows = await internals.surfaceRows()
console.log('hud rows:', rows.map((r) => `${r.id}@${r.path}`).join(' | '))
if (!rows.some((r) => r.path === '/capyclaw/capyclaw/')) throw new Error('hud 未从注册表拿到 capyclaw')
if (!rows.some((r) => r.path === '/capyclaw/conductor/')) throw new Error('hud 未从注册表拿到 conductor')

for (const d of disposers.reverse()) if (typeof d === 'function') await d()
await workStore.close()
console.log('ACTIVATION-SMOKE PASS')
