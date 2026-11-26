/* 规则三（2026-11-25 用户新增）：正在运行的会话一定要出现在顶栏。
 * 宿主-only reconciler 单测：只纳真实 running + live + 非子代理；幂等；懒解析；
 * 周期运行器 start/stop/busy。与 session-watch 事故的区别由结构保证（见 lib 头注释）。
 *
 * 判活 fake 的形状刻意保持成【宿主 agents 服务】：{get(id) ⇒ {status:'idle'|'running'}}。
 * 2026-11-26 回归背景：原实现判活读 sess.get(id).getSnapshot().running，而宿主 Session
 * 根本没有 getSnapshot（那是 renderer 投影 API），导致判活恒 false、activity 恒空、
 * 规则三静默失效。下面的 fake 不再提供任何 getSnapshot ⇒ 任何走回快照判活的实现都会
 * 在本文件里失败（第一个用例即空 admitted/空 activity）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { reconcileRunningTabs, createRunningReconcile, RUNNING_RECONCILE_INTERVAL_MS } from '../lib/running-tabs.mjs'

/** admit 桩：模拟 tabStore.admit 语义（已在集合内 changed:false）。 */
function admitSpy(initial = []) {
  const ids = new Set(initial)
  const calls = []
  return {
    ids, calls,
    admit: (id) => {
      calls.push(id)
      if (ids.has(id)) return { ok: true, changed: false }
      ids.add(id)
      return { ok: true, changed: true }
    },
  }
}

function rec(id, { live = true, origin, running = true, parentSession } = {}) {
  return { header: { id, ...(origin ? { origin } : {}), ...(parentSession ? { parentSession } : {}) }, live }
}

/** agents 服务替身：只有 get(id).status（AgentStatus 'idle'|'running'），没有 getSnapshot。 */
function agentsOf(map) {
  return { get: (id) => (id in map ? { status: map[id] ? 'running' : 'idle' } : undefined) }
}

test('周期常量 5s', () => {
  assert.equal(RUNNING_RECONCILE_INTERVAL_MS, 5000)
})

test('running+live+非子代理 ⇒ 纳入；来源由调用方绑定 running', async () => {
  const spy = admitSpy()
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('run-1'), rec('run-2')],
    agents: agentsOf({ 'run-1': true, 'run-2': true }),
    admit: spy.admit,
  })
  assert.equal(out.ready, true)
  assert.deepEqual(out.admitted, ['run-1', 'run-2'])
  assert.deepEqual([...spy.ids], ['run-1', 'run-2'])
})

test('回归 2026-11-26：判活只认 agents.status（AgentStatus），不认 renderer 的 getSnapshot', async () => {
  const spy = admitSpy()
  // 只有 getSnapshot() 的对象不是活 Agent（宿主 Session/Agent 的真实形状里没有 running 字段）：
  // 走回快照判活的实现会在这里误纳，或恒不纳入——两种情况都由断言钉死。
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('snap-only')],
    agents: { get: () => ({ getSnapshot: () => ({ running: true }) }) },
    admit: spy.admit,
  })
  assert.deepEqual(out.admitted, [], '快照对象没有 status ⇒ 不算 running')
  assert.deepEqual(out.activity, {})
  // 真实宿主形状：agents.get(id).status === 'running'
  const out2 = await reconcileRunningTabs({
    listSessions: async () => [rec('agent-run')],
    agents: agentsOf({ 'agent-run': true }),
    admit: spy.admit,
  })
  assert.deepEqual(out2.admitted, ['agent-run'])
  assert.deepEqual(out2.activity, { 'agent-run': { running: true, subagents: [] } })
})

test('冷会话（live===false）不纳入', async () => {
  const spy = admitSpy()
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('cold', { live: false })],
    agents: agentsOf({ cold: true }),
    admit: spy.admit,
  })
  assert.deepEqual(out.admitted, [])
  assert.deepEqual(spy.calls, [], '冷会话根本不查 running')
})

test('子代理（origin===subagent）不纳入', async () => {
  const spy = admitSpy()
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('child', { origin: 'subagent' })],
    agents: agentsOf({ child: true }),
    admit: spy.admit,
  })
  assert.deepEqual(out.admitted, [])
})

test('live 但非 running（空闲/已停止）不纳入——不是「凡 live 就纳入」', async () => {
  const spy = admitSpy()
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('idle'), rec('stopped')],
    agents: agentsOf({ idle: false, stopped: false }),
    admit: spy.admit,
  })
  assert.deepEqual(out.admitted, [])
  assert.deepEqual(spy.calls, [])
})

test('agents.get 缺席 ⇒ 不纳入（服务未就绪静默）', async () => {
  const spy = admitSpy()
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('x')],
    agents: { get: () => undefined },
    admit: spy.admit,
  })
  assert.equal(out.ready, true)
  assert.deepEqual(out.admitted, [])
  const out2 = await reconcileRunningTabs({ listSessions: async () => [rec('x')], agents: undefined, admit: spy.admit })
  assert.deepEqual(out2.admitted, [])
})

test('幂等：已在集合内 changed:false 不计入 admitted（无需 handled 集合）', async () => {
  const spy = admitSpy(['already'])
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('already'), rec('fresh')],
    agents: agentsOf({ already: true, fresh: true }),
    admit: spy.admit,
  })
  assert.deepEqual(out.admitted, ['fresh'], '只统计真正新纳入的')
  assert.deepEqual(spy.calls, ['already', 'fresh'], '每拍都会确保在集合内')
})

test('停止后再拍：不再 running ⇒ 不再纳入（标签只人为关，不会被重纳）', async () => {
  const spy = admitSpy()
  // 用可变 map 模拟状态翻转（idle ⇄ running）
  const map = { s: true }
  const deps = {
    listSessions: async () => [rec('s')],
    agents: { get: (id) => (id in map ? { status: map[id] ? 'running' : 'idle' } : undefined) },
    admit: spy.admit,
  }
  await reconcileRunningTabs(deps)
  assert.deepEqual([...spy.ids], ['s'])
  map.s = false // 用户 cancel 停止
  const out = await reconcileRunningTabs(deps)
  assert.deepEqual(out.admitted, [])
  assert.deepEqual([...spy.ids], ['s'], '已纳入的标签保留（只人为关）')
})

test('listSessions 抛错 ⇒ ready:false（下一拍重试，不崩）', async () => {
  const spy = admitSpy()
  const out = await reconcileRunningTabs({
    listSessions: async () => { throw new Error('query down') },
    agents: agentsOf({}),
    admit: spy.admit,
  })
  assert.equal(out.ready, false)
  assert.deepEqual(out.admitted, [])
})

test('依赖缺失 ⇒ ready:false；记录形状兼容裸 header（无 .header 包装）', async () => {
  const out = await reconcileRunningTabs({})
  assert.equal(out.ready, false)
  const spy = admitSpy()
  const out2 = await reconcileRunningTabs({
    listSessions: async () => [{ id: 'bare', origin: undefined }],
    agents: agentsOf({ bare: true }),
    admit: spy.admit,
  })
  assert.deepEqual(out2.admitted, ['bare'])
})

test('agents 支持零参解析函数（懒解析：装配早于服务注册也不丢）', async () => {
  const spy = admitSpy()
  let svc = null
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('late')],
    agents: () => svc,
    admit: spy.admit,
  })
  assert.deepEqual(out.admitted, [], '服务未注册时静默')
  svc = agentsOf({ late: true })
  const out2 = await reconcileRunningTabs({
    listSessions: async () => [rec('late')],
    agents: () => svc,
    admit: spy.admit,
  })
  assert.deepEqual(out2.admitted, ['late'], '晚注册后下一拍即捕捉')
})

test('周期运行器：start 立即跑一拍 + 周期 tick；stop 后不再跑', async () => {
  const spy = admitSpy()
  let n = 0
  const r = createRunningReconcile({
    listSessions: async () => { n += 1; return [rec('t-' + n)] },
    agents: () => ({ get: () => ({ status: 'running' }) }),
    admit: spy.admit,
    intervalMs: 15,
  })
  r.start()
  await new Promise(res => setTimeout(res, 50))
  assert.ok(n >= 2, `至少跑了首拍+周期拍（实际 ${n}）`)
  r.stop()
  const after = n
  await new Promise(res => setTimeout(res, 40))
  assert.equal(n, after, 'stop 后不再扫描')
  assert.ok(spy.ids.size >= 2)
})

test('周期运行器：缺 listSessions/admit 直接抛（装配错误要看得见）；tick 防重入', async () => {
  assert.throws(() => createRunningReconcile({ admit: () => {} }), /listSessions/)
  assert.throws(() => createRunningReconcile({ listSessions: async () => [] }), /admit/)
  let release
  const gate = new Promise(res => { release = res })
  const r = createRunningReconcile({
    listSessions: () => gate.then(() => []),
    admit: () => ({ ok: true, changed: false }),
  })
  const t1 = r.tick()
  const t2 = await r.tick()
  assert.equal(t2, null, 'busy 时第二拍直接返回 null')
  release()
  await t1
})

/* ---- 2026-11-25 用户再授权（规则三扩展）：父会话有运行中子代理也按 running 管理 ---- */

test('父本身空闲 + 运行中子代理（parentSession）⇒ 纳入父；activity 记子代理', async () => {
  const spy = admitSpy()
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('parent'), rec('child', { origin: 'subagent', parentSession: 'parent' })],
    agents: agentsOf({ parent: false, child: true }),
    admit: spy.admit,
  })
  assert.deepEqual(out.admitted, ['parent'], '父本身空闲但子代理在跑 ⇒ 纳入父')
  assert.deepEqual(out.activity, { parent: { running: false, subagents: ['child'] } })
})

test('父本身空闲 + 子代理也空闲 ⇒ 不纳入；activity 空', async () => {
  const spy = admitSpy()
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('parent'), rec('child', { origin: 'subagent', parentSession: 'parent' })],
    agents: agentsOf({ parent: false, child: false }),
    admit: spy.admit,
  })
  assert.deepEqual(out.admitted, [])
  assert.deepEqual(out.activity, {})
})

test('父自身 running + 子代理 running ⇒ 纳入一次；activity.running=true 且含子代理', async () => {
  const spy = admitSpy()
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('parent'), rec('child', { origin: 'subagent', parentSession: 'parent' })],
    agents: agentsOf({ parent: true, child: true }),
    admit: spy.admit,
  })
  assert.deepEqual(out.admitted, ['parent'])
  assert.deepEqual(out.activity, { parent: { running: true, subagents: ['child'] } })
})

test('嵌套子代理（孙）上卷到最近非子代理祖先；中间子代理不占顶栏', async () => {
  const spy = admitSpy()
  const out = await reconcileRunningTabs({
    listSessions: async () => [
      rec('root'),
      rec('mid', { origin: 'subagent', parentSession: 'root' }),
      rec('leaf', { origin: 'subagent', parentSession: 'mid' }),
    ],
    agents: agentsOf({ root: false, mid: false, leaf: true }),
    admit: spy.admit,
  })
  assert.deepEqual(out.admitted, ['root'], '孙运行 ⇒ 上卷到 root')
  assert.deepEqual(out.activity, { root: { running: false, subagents: ['leaf'] } })
})

test('冷子代理（live===false）即使快照 running 也不上卷', async () => {
  const spy = admitSpy()
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('parent'), rec('child', { origin: 'subagent', parentSession: 'parent', live: false })],
    agents: agentsOf({ parent: false, child: true }),
    admit: spy.admit,
  })
  assert.deepEqual(out.admitted, [])
  assert.deepEqual(out.activity, {})
})

test('子代理本身永不进 activity/顶栏（只上卷给祖先）', async () => {
  const spy = admitSpy()
  const out = await reconcileRunningTabs({
    listSessions: async () => [rec('child', { origin: 'subagent', parentSession: 'ghost' })],
    agents: agentsOf({ child: true }),
    admit: spy.admit,
  })
  assert.deepEqual(out.admitted, [], '祖先不在列表 ⇒ 无处上卷，子代理自身不占顶栏')
  assert.deepEqual(out.activity, {})
})

test('createRunningReconcile.getActivity 暴露最近成功拍 activity；ready=false 不覆盖', async () => {
  const spy = admitSpy()
  const map = { parent: false, child: true }
  let down = false
  const r = createRunningReconcile({
    listSessions: async () => {
      if (down) throw new Error('query down')
      return [rec('parent'), rec('child', { origin: 'subagent', parentSession: 'parent' })]
    },
    agents: { get: (id) => (id in map ? { status: map[id] ? 'running' : 'idle' } : undefined) },
    admit: spy.admit,
  })
  await r.tick()
  assert.deepEqual(r.getActivity(), { parent: { running: false, subagents: ['child'] } })
  down = true
  await r.tick() // ready=false
  assert.deepEqual(r.getActivity(), { parent: { running: false, subagents: ['child'] } }, '失败拍不清空已有 activity')
  r.stop()
})

test('createRunningReconcile.getStatus 暴露判活自检（agentsReady/scanned/active），让静默失效可见', async () => {
  // agents 服务缺席：ready 仍 true（列表可用），但 agentsReady=false ⇒ 判活不可能成立。
  const r1 = createRunningReconcile({
    listSessions: async () => [rec('a')],
    agents: () => null,
    admit: () => ({ ok: true, changed: false }),
  })
  const out1 = await r1.tick()
  assert.equal(r1.getStatus().ready, true)
  assert.equal(r1.getStatus().agentsReady, false, 'agents 缺席必须显式暴露，不能只表现为 activity 空')
  assert.equal(r1.getStatus().scanned, 1)
  assert.equal(r1.getStatus().active, 0)
  assert.equal(out1.agentsReady, false)
  r1.stop()

  // agents 就位 + 一个 running ⇒ agentsReady=true、active=1、at 有值。
  const r2 = createRunningReconcile({
    listSessions: async () => [rec('b'), rec('c')],
    agents: agentsOf({ b: true, c: false }),
    admit: () => ({ ok: true, changed: true }),
  })
  await r2.tick()
  const st = r2.getStatus()
  assert.equal(st.ready, true)
  assert.equal(st.agentsReady, true)
  assert.equal(st.scanned, 2)
  assert.equal(st.active, 1)
  assert.ok(st.at > 0, '记录自检时间戳')
  r2.stop()
})