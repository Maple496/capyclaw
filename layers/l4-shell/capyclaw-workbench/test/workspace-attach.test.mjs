/* workspace-attach 单测：纯函数注入 fake，验证「按 cwd 登记进已存在工作区」与
 * 「周期补登记」的行为契约（规则⑤：远程 cwd-only 创建的工作区归属）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  sameWorkspacePath,
  findWorkspaceByCwd,
  attachSessionByCwd,
  reconcileWorkspaceMembership,
  createWorkspaceReconcile,
  WORKSPACE_RECONCILE_INTERVAL_MS,
} from '../lib/workspace-attach.mjs'

/* fake 工作区：path + 成员表 + attachSession（记录调用）。 */
function fakeWs(path, sessionIds = []) {
  const ws = {
    path,
    sessionIds: [...sessionIds],
    attachCalls: [],
    async attachSession(id) { ws.attachCalls.push(id); ws.sessionIds.push(id) },
  }
  return ws
}
function fakeRegistry(...workspaces) {
  return { list: () => workspaces }
}
const rec = (id, over = {}) => ({ header: { id, ...over }, live: true, persisted: true })

test('sameWorkspacePath：Windows 分隔符/大小写/尾斜杠归一', () => {
  assert.equal(sameWorkspacePath('C:\\Work\\Dev', 'c:/work/dev/', 'win32'), true)
  assert.equal(sameWorkspacePath('C:/work/dev', 'C:/work/dev', 'win32'), true)
  assert.equal(sameWorkspacePath('C:/work/dev', 'C:/work/other', 'win32'), false)
})

test('sameWorkspacePath：posix 区分大小写', () => {
  assert.equal(sameWorkspacePath('/a/B', '/a/b', 'linux'), false)
  assert.equal(sameWorkspacePath('/a/b/', '/a/b', 'linux'), true)
})

test('sameWorkspacePath：空/非法输入 ⇒ false', () => {
  assert.equal(sameWorkspacePath('', 'C:/x', 'win32'), false)
  assert.equal(sameWorkspacePath(null, undefined, 'win32'), false)
  assert.equal(sameWorkspacePath(42, 'C:/x', 'win32'), false)
})

test('findWorkspaceByCwd：命中匹配项；无匹配/非法输入 ⇒ undefined（不新建）', () => {
  const a = fakeWs('C:/a'); const b = fakeWs('C:/b')
  assert.equal(findWorkspaceByCwd([a, b], 'C:/b/', 'win32'), b)
  assert.equal(findWorkspaceByCwd([a, b], 'C:/c', 'win32'), undefined)
  assert.equal(findWorkspaceByCwd(null, 'C:/a', 'win32'), undefined)
  assert.equal(findWorkspaceByCwd([a], '', 'win32'), undefined)
})

test('attachSessionByCwd：匹配 ⇒ 登记并返回 true', async () => {
  const ws = fakeWs('C:/work')
  const ok = await attachSessionByCwd(fakeRegistry(ws), 's-1', 'C:/work', 'win32')
  assert.equal(ok, true)
  assert.deepEqual(ws.attachCalls, ['s-1'])
})

test('attachSessionByCwd：已是成员 ⇒ 幂等 true，不重复 attach', async () => {
  const ws = fakeWs('C:/work', ['s-1'])
  const ok = await attachSessionByCwd(fakeRegistry(ws), 's-1', 'C:/work', 'win32')
  assert.equal(ok, true)
  assert.deepEqual(ws.attachCalls, [])
})

test('attachSessionByCwd：无匹配工作区 ⇒ false，不新建', async () => {
  const ws = fakeWs('C:/other')
  const ok = await attachSessionByCwd(fakeRegistry(ws), 's-1', 'C:/work', 'win32')
  assert.equal(ok, false)
  assert.deepEqual(ws.attachCalls, [])
})

test('attachSessionByCwd：缺服务/非法 id ⇒ false', async () => {
  assert.equal(await attachSessionByCwd(null, 's-1', 'C:/work', 'win32'), false)
  assert.equal(await attachSessionByCwd({}, 's-1', 'C:/work', 'win32'), false)
  assert.equal(await attachSessionByCwd(fakeRegistry(fakeWs('C:/work')), '', 'C:/work', 'win32'), false)
})

test('attachSessionByCwd：attach 抛错（如 realpath 不匹配）⇒ false 不抛', async () => {
  const ws = fakeWs('C:/work')
  ws.attachSession = async () => { throw new Error('cwd mismatch') }
  const ok = await attachSessionByCwd(fakeRegistry(ws), 's-1', 'C:/work', 'win32')
  assert.equal(ok, false)
})

test('补登记：运行中、未认领、cwd 匹配的会话被登记（46d7 场景）', async () => {
  const ws = fakeWs('C:/work/dev')
  const records = [rec('s-remote', { cwd: 'C:/work/dev' })]
  const r = await reconcileWorkspaceMembership({
    listSessions: async () => records,
    workspaceRegistry: fakeRegistry(ws),
    platform: 'win32',
  })
  assert.equal(r.ready, true)
  assert.deepEqual(r.attached, ['s-remote'])
  assert.deepEqual(ws.attachCalls, ['s-remote'])
})

test('补登记：冷会话/子代理/已认领/无 cwd/无匹配一律跳过', async () => {
  const ws = fakeWs('C:/work', ['s-placed'])
  const other = fakeWs('C:/other')
  const records = [
    { header: { id: 's-cold', cwd: 'C:/work' }, live: false },        // 冷
    rec('s-sub', { cwd: 'C:/work', origin: 'subagent' }),              // 子代理
    rec('s-placed', { cwd: 'C:/work' }),                               // 已被认领（尊重摆放）
    rec('s-nocwd'),                                                    // 无 cwd
    rec('s-nomatch', { cwd: 'C:/nowhere' }),                           // 无匹配工作区
    rec('s-ok', { cwd: 'C:/work' }),                                   // 唯一应登记
  ]
  const r = await reconcileWorkspaceMembership({
    listSessions: async () => records,
    workspaceRegistry: fakeRegistry(ws, other),
    platform: 'win32',
  })
  assert.deepEqual(r.attached, ['s-ok'])
  assert.deepEqual(ws.attachCalls, ['s-ok'])
  assert.deepEqual(other.attachCalls, [])
})

test('补登记：已认领判定跨全部工作区（在别的工作区也算认领）', async () => {
  const a = fakeWs('C:/a'); const b = fakeWs('C:/work', ['s-elsewhere'])
  const r = await reconcileWorkspaceMembership({
    listSessions: async () => [rec('s-elsewhere', { cwd: 'C:/work' })],
    workspaceRegistry: fakeRegistry(a, b),
    platform: 'win32',
  })
  assert.deepEqual(r.attached, [], '已在某工作区 ⇒ 不重复登记/不搬动')
})

test('补登记：依赖缺失 ⇒ ready=false；非数组记录容错', async () => {
  const r1 = await reconcileWorkspaceMembership({})
  assert.equal(r1.ready, false)
  const r2 = await reconcileWorkspaceMembership({
    listSessions: async () => null,
    workspaceRegistry: fakeRegistry(fakeWs('C:/work')),
    platform: 'win32',
  })
  assert.equal(r2.ready, true)
  assert.deepEqual(r2.attached, [])
})

test('createWorkspaceReconcile：缺参抛错；间隔常量 5000', () => {
  assert.equal(WORKSPACE_RECONCILE_INTERVAL_MS, 5000)
  assert.throws(() => createWorkspaceReconcile({}), /listSessions/)
  assert.throws(() => createWorkspaceReconcile({ listSessions: async () => [] }), /workspaceRegistry/)
})

test('运行器：失败重试；handled 集合保证只登记一次、不重纳', async () => {
  const ws = fakeWs('C:/work')
  let listCalls = 0
  const registry = {
    list() {
      listCalls += 1
      if (listCalls === 1) throw new Error('registry 尚未初始化')
      return [ws]
    },
  }
  const runner = createWorkspaceReconcile({
    listSessions: async () => [rec('s-remote', { cwd: 'C:/work' })],
    workspaceRegistry: registry,
    platform: 'win32',
  })
  const first = await runner.tick()
  assert.equal(first, null, '首拍失败 ⇒ null，下一拍重试')
  const second = await runner.tick()
  assert.deepEqual(second.attached, ['s-remote'])
  assert.equal(runner.handledCount, 1, '已登记 ⇒ 记入 handled')
  const third = await runner.tick()
  assert.deepEqual(third.attached, [], 'handled 里的会话不再重纳')
  assert.deepEqual(ws.attachCalls, ['s-remote'], '只登记一次')
})

test('运行器：懒解析 workspaceRegistry（装配早于服务注册也不丢）', async () => {
  const ws = fakeWs('C:/work')
  let registered = false
  const runner = createWorkspaceReconcile({
    listSessions: async () => [rec('s-late', { cwd: 'C:/work' })],
    workspaceRegistry: () => (registered ? fakeRegistry(ws) : null),
    platform: 'win32',
  })
  const before = await runner.tick()
  assert.equal(before.ready, false, '服务未注册 ⇒ ready=false，不抛')
  registered = true
  const after = await runner.tick()
  assert.deepEqual(after.attached, ['s-late'], '服务晚注册后下一拍即登记')
})

test('运行器：start/stop 用周期定时器，stop 后不再拍（fake timers）', async () => {
  const origSet = globalThis.setInterval
  const origClear = globalThis.clearInterval
  const scheduled = []
  let cleared = 0
  globalThis.setInterval = (fn, ms) => { const t = { fn, ms, unref() { t.unrefd = true } }; scheduled.push(t); return t }
  globalThis.clearInterval = (t) => { cleared += 1; t.cleared = true }
  try {
    const ws = fakeWs('C:/work')
    const runner = createWorkspaceReconcile({
      listSessions: async () => [rec('s-1', { cwd: 'C:/work' })],
      workspaceRegistry: fakeRegistry(ws),
      platform: 'win32',
    })
    runner.start()
    assert.equal(scheduled.length, 1)
    assert.equal(scheduled[0].ms, 5000)
    assert.equal(scheduled[0].unrefd, true, '定时器 unref 不吊住进程')
    runner.start() // 幂等
    assert.equal(scheduled.length, 1)
    await new Promise((r) => setTimeout(r, 0)) // 让 start 的即时首拍跑完
    assert.deepEqual(ws.attachCalls, ['s-1'], '首拍即登记')
    const again = await scheduled[0].fn()
    assert.deepEqual(again.attached, [], 'handled 里的会话周期拍不重纳')
    runner.stop()
    assert.ok(scheduled[0].cleared, 'stop 清定时器')
    await runner.tick()
    assert.deepEqual(ws.attachCalls, ['s-1'], 'stop 后不重复登记')
  } finally {
    globalThis.setInterval = origSet
    globalThis.clearInterval = origClear
  }
})