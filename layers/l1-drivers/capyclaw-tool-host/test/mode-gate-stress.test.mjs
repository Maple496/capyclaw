import './_isolated-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createToolHost, defineTool, defineCapability, createRegistry, runWithCallerSession } from '../src/index.mjs'
import { openSessionState } from '@capyclaw/plugin-kit/store/session-state'

/* 忠实复刻 DSH tools 三闸：register(def, options) 读 options.when；resolve 逐工具求值 when；
 * guard 单调拒绝；dispatch 先 guard 后 when。与真实 dsh-tools/src/index.ts 语义一致。 */
function dshTools() {
  const defs = new Map()
  const guards = []
  const agentFor = (sid) => ({ agent: { session: { id: sid } } })
  return {
    defs, guards,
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
      for (const g of guards) { const r = g({ name, arguments: {}, ...agentFor(sid) }); if (r) return typeof r === 'string' ? { reason: r } : r }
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

const DOMAINS = ['browser', 'rsp', 'ppt', 'canvas']
const toolName = (d, i) => `${d}_tool${i}`

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-stress-'))
  return { store: openSessionState({ dir }), dir }
}

/* 建一个 host：真实会话状态文件 底座 + 四领域各 3 工具 + 核心 mode_*（经 install 注册）。 */
function boot(store, tools) {
  const host = createToolHost({ getWorkStore: () => store })
  for (const d of DOMAINS) {
    const cap = defineCapability({
      id: `${d}.cap`, domain: d,
      tools: [0, 1, 2].map((i) => defineTool({ name: toolName(d, i), kind: i === 0 ? 'read' : 'write', handler: () => `${d}${i}` })),
    })
    const registry = createRegistry([cap])
    host.registerWithDsh({ tools }, registry)
  }
  host.modeGate.install(tools) // 注册核心 mode_lock/mode_status + guard
  return host
}

test('压力·可见性矩阵：40 会话 × 4 领域，锁定后仅本领域+核心可见，其余全隐藏', async () => {
  const { store, dir } = tmpStore()
  try {
    const tools = dshTools()
    boot(store, tools)
    const core = ['mode_lock', 'mode_status']
    for (let s = 0; s < 40; s++) {
      const sid = `sess-${s}`
      const lockTo = DOMAINS[s % DOMAINS.length]
      store.claimSessionMode(sid, lockTo, 'stress', { explicit: true })
      const visible = await tools.declarations(sid)
      const expected = [...core, ...DOMAINS.filter((d) => d === lockTo).flatMap((d) => [0, 1, 2].map((i) => toolName(d, i)))].sort()
      assert.deepEqual(visible, expected, `session ${sid} locked ${lockTo}`)
      // 异领域每个工具都被硬拒
      for (const d of DOMAINS.filter((x) => x !== lockTo)) {
        for (let i = 0; i < 3; i++) {
          const r = await tools.dispatch(toolName(d, i), {}, sid)
          assert.ok(r.denied && r.denial.info.code === 'SESSION_MODE_LOCKED', `${sid} ${toolName(d, i)} should be denied`)
        }
      }
      // 本领域可用
      const ok = await tools.dispatch(toolName(lockTo, 1), {}, sid)
      assert.ok(ok.result, `${sid} same-domain should work`)
    }
    // 未锁定会话：全部可见
    const free = await tools.declarations('never-locked')
    assert.equal(free.length, DOMAINS.length * 3 + core.length)
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('压力·并发认领竞争：同会话 50 路并发 claim，仅首个种类落定（终生固化）', async () => {
  const { store, dir } = tmpStore()
  try {
    const sid = 'race-sess'
    const kinds = DOMAINS
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      Promise.resolve().then(() => store.claimSessionMode(sid, kinds[i % kinds.length], `w${i}`, { explicit: true }))))
    const winners = results.filter((r) => r.ok && r.fresh)
    assert.equal(winners.length, 1, 'exactly one fresh claim wins')
    const settled = store.getSessionMode(sid).kind
    for (const r of results) {
      if (r.ok) assert.equal(r.kind, settled)
      else assert.equal(r.lockedTo, settled)
    }
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('压力·锁缓存零复读：落定后 modeOf 不再读 store（1000 次查询 readCount 不增）', () => {
  let reads = 0
  const ws = { getSessionMode: (sid) => { reads++; return sid === 's1' ? { kind: 'rsp' } : null }, claimSessionMode: () => ({ ok: true }) }
  const host = createToolHost({ getWorkStore: () => ws })
  host.modeGate.declareTools('browser', ['browser_x'], 'browser')
  const when = host.modeGate.whenFor('browser_x')
  when({ agent: { session: { id: 's1' } } }) // 首次落定缓存
  const before = reads
  for (let i = 0; i < 1000; i++) when({ agent: { session: { id: 's1' } } })
  assert.equal(reads, before, 'settled lock must be cached, no re-read')
})

test('压力·install 幂等风暴：100 次 install 只挂 1 guard、核心工具各注册 1 次', () => {
  const tools = dshTools()
  const host = createToolHost({})
  for (let i = 0; i < 100; i++) host.modeGate.install(tools)
  assert.equal(tools.guards.length, 1)
  const names = [...tools.defs.keys()]
  assert.equal(names.filter((n) => n === 'mode_lock').length, 1)
  assert.equal(names.filter((n) => n === 'mode_status').length, 1)
})

test('压力·真实会话状态文件 重启持久：锁→关库→重开→仍锁定且屏蔽仍生效', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-persist-'))
  try {
    const s1 = openSessionState({ dir })
    const t1 = dshTools()
    boot(s1, t1)
    s1.claimSessionMode('persist', 'rsp', 'stress', { explicit: true })
    assert.ok(!(await t1.declarations('persist')).includes('browser_tool0'))
    s1.close()
    const s2 = openSessionState({ dir })
    assert.equal(s2.getSessionMode('persist').kind, 'rsp')
    const t2 = dshTools()
    boot(s2, t2)
    const vis = await t2.declarations('persist')
    assert.ok(!vis.includes('browser_tool0') && !vis.includes('ppt_tool0'))
    assert.ok(vis.includes('rsp_tool0'))
    const denied = await t2.dispatch('browser_tool1', {}, 'persist')
    assert.ok(denied.denied)
    s2.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('边界·降级：无底座 / 无 sid / 缺 context → 恒可见、guard 放行', async () => {
  const tools = dshTools()
  const host = createToolHost({ getWorkStore: () => null }) // 无底座
  const cap = defineCapability({ id: 'b', domain: 'browser', tools: [defineTool({ name: 'browser_x', handler: () => 1 })] })
  host.registerWithDsh({ tools }, createRegistry([cap]))
  host.modeGate.install(tools)
  assert.ok((await tools.declarations('any')).includes('browser_x'))
  assert.equal(host.modeGate.guard({ name: 'browser_x', agent: { session: { id: 'any' } } }), undefined)
  assert.equal(host.modeGate.whenFor('browser_x')({}), true) // 缺 context
  assert.equal(host.modeGate.whenFor('browser_x')({ agent: {} }), true) // 缺 session
})

test('边界·未知工具 guard 放行；filterEntries 与可见性一致', async () => {
  const { store, dir } = tmpStore()
  try {
    const tools = dshTools()
    const host = boot(store, tools)
    store.claimSessionMode('s', 'rsp', 'stress', { explicit: true })
    assert.equal(host.modeGate.guard({ name: 'totally_unknown', agent: { session: { id: 's' } } }), undefined)
    // 描述符发现面与工具可见性一致
    for (const d of DOMAINS) for (let i = 0; i < 3; i++) {
      host.registerCapabilityDescriptor({ name: toolName(d, i), suite: d, capability: toolName(d, i), tool: toolName(d, i), controlMode: 'interface', kind: 'write', produces: [], consumes: [] }, { baseUrl: 'http://x' })
    }
    const found = runWithCallerSession('s', () => host.discoverCapabilities({}).map((e) => e.suite))
    assert.deepEqual([...new Set(found)].sort(), ['rsp'])
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('压力·多套件声明顺序排列：任意 declareTools 顺序结果一致', () => {
  const perms = [['browser', 'rsp', 'ppt', 'canvas'], ['canvas', 'ppt', 'rsp', 'browser'], ['rsp', 'canvas', 'browser', 'ppt']]
  const baseline = null
  let ref
  for (const order of perms) {
    const ws = { getSessionMode: (sid) => (sid === 's' ? { kind: 'ppt' } : null) }
    const host = createToolHost({ getWorkStore: () => ws })
    for (const d of order) host.modeGate.declareTools(d, [toolName(d, 0)], d)
    const vis = DOMAINS.map((d) => host.modeGate.whenFor(toolName(d, 0))({ agent: { session: { id: 's' } } }))
    if (ref === undefined) ref = vis
    assert.deepEqual(vis, ref, 'declaration order must not change visibility')
  }
  assert.deepEqual(ref, [false, false, true, false]) // 锁 ppt：仅 ppt 可见
})