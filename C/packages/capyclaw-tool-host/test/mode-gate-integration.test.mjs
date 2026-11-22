/**
 * 会话模式锁——真实底座集成验证。
 * 与 mode-gate.test.mjs（fake 底座）不同，这里用真实 capyclaw-work-store（SQLite）：
 *   driver apply → mode_lock 显式锁定（落盘）→ registerWithDsh 的 when/guard
 *   → 异领域工具从声明中消失 + 分发硬拒 → 重启底座后锁仍在。
 * tools 服务 stub 忠实复刻 DSH 语义：when:false 同时排除声明与分发；guard 单调拒绝。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createToolHost, defineTool, defineCapability, runWithCallerSession } from '../src/index.mjs'
import { apply as driverApply } from '../lib/host.mjs'
import { createWorkStore } from '../../capyclaw-work-store/src/index.mjs'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mode-gate-int-'))
}

/* 忠实复刻 DSH ToolsService 的三道闸语义（register/when/guard）。 */
function dshTools() {
  const defs = new Map()
  const guards = []
  const agentFor = (sid) => ({ agent: { session: { id: sid } } })
  return {
    defs,
    guards,
    register(def, options = {}) { defs.set(def.name, { ...def, when: options.when }); return () => defs.delete(def.name) },
    guard(g) { guards.push(g); return () => { const i = guards.indexOf(g); if (i >= 0) guards.splice(i, 1) } },
    async declarations(sid) {
      const out = []
      for (const def of defs.values()) {
        const visible = def.when ? await def.when(agentFor(sid)) : true
        if (visible) out.push(def.name)
      }
      return out.sort()
    },
    checkGuards(name, sid) {
      for (const g of guards) {
        const r = g({ name, arguments: {}, ...agentFor(sid) })
        if (r) return typeof r === 'string' ? { reason: r } : r
      }
      return null
    },
    async dispatch(name, args, sid) {
      const denial = this.checkGuards(name, sid)
      if (denial) return { denied: true, denial }
      const def = defs.get(name)
      if (!def) return { missing: true }
      const visible = def.when ? await def.when(agentFor(sid)) : true
      if (!visible) return { excluded: true }
      return { result: await def.execute(args, { name, ...agentFor(sid) }) }
    },
  }
}

function boot(store, tools) {
  const provided = {}
  const ctx = {
    provide(name, svc) { provided[name] = svc; return () => {} },
    reflect: { get(name) { if (name === 'workStore') return store; if (name === 'tools') return tools; return null } },
  }
  driverApply(ctx, {})
  return provided.toolHost
}

function suiteRegistries(host) {
  const browser = host.createRegistry([
    defineCapability({
      id: 'browser.navigation',
      tools: [
        defineTool({ name: 'browser_navigate', description: '打开网址', inputSchema: { type: 'object' }, handler: () => ({ opened: true }) }),
        defineTool({ name: 'browser_snapshot', description: '快照', inputSchema: { type: 'object' }, kind: 'read', handler: () => ({ snap: true }) }),
      ],
    }),
  ], { domain: 'browser' })
  const rsp = host.createRegistry([
    defineCapability({
      id: 'rsp.control',
      tools: [
        defineTool({ name: 'rsp_screen', description: '抓帧', inputSchema: { type: 'object' }, kind: 'read', handler: () => ({ frame: true }) }),
        defineTool({ name: 'rsp_mouse', description: '鼠标', inputSchema: { type: 'object' }, handler: () => ({ clicked: true }) }),
      ],
    }),
  ], { domain: 'rsp' })
  return { browser, rsp }
}

const execFor = (sid, name) => ({ name, agent: { session: { id: sid } } })
/* registerWithDsh 会把返回值归一化成 DSH content 块；取回原始 JSON 载荷。 */
const payload = (result) => JSON.parse(result.content[0].text)

test('端到端（真实 SQLite）：mode_lock 锁定 rsp → browser 工具从声明消失且分发硬拒', async () => {
  const dir = tmpDir()
  const store = createWorkStore({ dir })
  const tools = dshTools()
  const host = boot(store, tools)
  const { browser, rsp } = suiteRegistries(host)
  host.registerWithDsh({ tools }, browser)
  host.registerWithDsh({ tools }, rsp)

  // 未锁定：两个领域的工具都在声明里
  const before = await tools.declarations('s1')
  assert.ok(before.includes('browser_navigate'))
  assert.ok(before.includes('rsp_mouse'))
  assert.ok(before.includes('mode_lock'))

  // 用户显式锁定 rsp（框架核心工具，真实落盘）
  const locked = await tools.defs.get('mode_lock').execute({ kind: 'rsp' }, execFor('s1', 'mode_lock'))
  assert.equal(locked.ok, true)
  assert.equal(store.getSessionMode('s1').kind, 'rsp')
  assert.equal(store.getSessionMode('s1').explicit, true)

  // 锁定后：s1 的声明只剩 rsp + 无领域核心工具；browser 全部消失（含 read）
  const after = await tools.declarations('s1')
  assert.ok(!after.includes('browser_navigate'), 'browser_navigate 应被屏蔽')
  assert.ok(!after.includes('browser_snapshot'), 'read 工具同样屏蔽')
  assert.ok(after.includes('rsp_screen'))
  assert.ok(after.includes('rsp_mouse'))
  assert.ok(after.includes('mode_lock'))
  assert.ok(after.includes('mode_status'))

  // 其他会话不受影响
  const other = await tools.declarations('s2')
  assert.ok(other.includes('browser_navigate'))

  // 分发硬拒（兜底闸）：即使绕过声明直接调 browser，也被 guard 拒绝
  const denied = await tools.dispatch('browser_navigate', { url: 'https://example.com' }, 's1')
  assert.equal(denied.denied, true)
  assert.equal(denied.denial.info.code, 'SESSION_MODE_LOCKED')
  // rsp 工具正常执行
  const okRsp = await tools.dispatch('rsp_mouse', { action: 'click', x: 1, y: 2 }, 's1')
  assert.deepEqual(payload(okRsp.result), { clicked: true })
  // 未锁定会话照常使用 browser
  const okBrowser = await tools.dispatch('browser_navigate', { url: 'https://example.com' }, 's2')
  assert.deepEqual(payload(okBrowser.result), { opened: true })

  // 异种类再锁被拒（终生固化）
  const conflict = await tools.defs.get('mode_lock').execute({ kind: 'browser' }, execFor('s1', 'mode_lock'))
  assert.equal(conflict.ok, false)
  assert.equal(conflict.lockedTo, 'rsp')

  // conductor 发现面：锁定会话里只发现 rsp 描述符
  const d = (name, suite) => host.registerCapabilityDescriptor(
    { name, suite, capability: name, tool: name, controlMode: 'interface', kind: 'write', produces: [], consumes: [] },
    { baseUrl: 'http://x' },
  )
  d('browser_navigate', 'browser')
  d('rsp_screen', 'rsp')
  const found = runWithCallerSession('s1', () => host.discoverCapabilities({}).map((e) => e.suite))
  assert.deepEqual(found, ['rsp'])

  store.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('锁跨进程重启持久：重开 SQLite 底座 + 重新注册，browser 依旧被屏蔽', async () => {
  const dir = tmpDir()
  const store1 = createWorkStore({ dir })
  const tools1 = dshTools()
  const host1 = boot(store1, tools1)
  const reg1 = suiteRegistries(host1)
  host1.registerWithDsh({ tools: tools1 }, reg1.browser)
  host1.registerWithDsh({ tools: tools1 }, reg1.rsp)
  await tools1.defs.get('mode_lock').execute({ kind: 'rsp' }, execFor('s1', 'mode_lock'))
  store1.close()

  // 模拟重启：新底座实例读同一目录，新 tools/host 重新注册
  const store2 = createWorkStore({ dir })
  assert.equal(store2.getSessionMode('s1').kind, 'rsp', '锁必须落盘持久')
  const tools2 = dshTools()
  const host2 = boot(store2, tools2)
  const reg2 = suiteRegistries(host2)
  host2.registerWithDsh({ tools: tools2 }, reg2.browser)
  host2.registerWithDsh({ tools: tools2 }, reg2.rsp)
  const after = await tools2.declarations('s1')
  assert.ok(!after.includes('browser_navigate'))
  assert.ok(after.includes('rsp_mouse'))
  const denied = await tools2.dispatch('browser_navigate', {}, 's1')
  assert.equal(denied.denied, true)

  store2.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('无底座降级：getWorkStore 返回 null 时一切照旧（不启用锁）', async () => {
  const tools = dshTools()
  const host = createToolHost({ getWorkStore: () => null })
  const { browser, rsp } = suiteRegistries(host)
  host.registerWithDsh({ tools }, browser)
  host.registerWithDsh({ tools }, rsp)
  const decl = await tools.declarations('s1')
  assert.ok(decl.includes('browser_navigate'))
  assert.ok(decl.includes('rsp_mouse'))
  const r = await tools.dispatch('browser_navigate', {}, 's1')
  assert.deepEqual(payload(r.result), { opened: true })
})