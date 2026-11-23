/* session-watch 单测（规则④宿主新会话探测，v2 按 live 纳入）：fake listSessions/enqueue 注入。
   验证差分语义——首拍即纳入启动前已存在的 live 会话、冷会话不纳入/变 live 再纳入、
   子代理不占标签、enrolled 修剪有界、用户关掉的标签不自动加回、防重入、查询失败容错。
   纯函数，不 import DSH 包。（v1「首拍只 seed」会漏掉重启前已存在的运行中远程会话，已废弃。） */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessionWatch, HOST_WATCH_INTERVAL_MS } from '../lib/session-watch.mjs'

/* 可控宿主会话列表：records 随测试推进改写，enqueue 收集每拍入队的 id。 */
function harness(initial = []) {
  let records = initial
  const enqueued = []
  const watch = createSessionWatch({
    listSessions: async () => records,
    enqueue: (ids) => { enqueued.push([...ids]) },
  })
  return {
    watch,
    enqueued,
    setRecords(next) { records = next },
    flat() { return enqueued.flat() },
  }
}
const rec = (id, origin) => ({ header: { id, ...(origin ? { origin } : {}) }, live: true, persisted: true })
const cold = (id) => ({ header: { id }, live: false, persisted: true })

test('导出探测周期常量 5000ms', () => {
  assert.equal(HOST_WATCH_INTERVAL_MS, 5000)
})

test('缺 listSessions/enqueue ⇒ 构造即抛', () => {
  assert.throws(() => createSessionWatch({ enqueue: () => {} }), /listSessions/)
  assert.throws(() => createSessionWatch({ listSessions: async () => [] }), /enqueue/)
})

test('首拍即纳入启动前已存在的 live 会话（46d7 场景：重启前就在跑的远程会话）', async () => {
  const h = harness([rec('old-1'), rec('old-2')])
  await h.watch.tick()
  assert.deepEqual(h.enqueued, [['old-1', 'old-2']], '运行中的旧会话首拍全部纳入')
})

test('新出现的 live 会话入队；已纳入的不重复', async () => {
  const h = harness([rec('old-1')])
  await h.watch.tick()                       // 纳入 old-1
  h.setRecords([rec('old-1'), rec('fork-1')])
  await h.watch.tick()                       // fork-1 新出现
  assert.deepEqual(h.enqueued, [['old-1'], ['fork-1']], '只入队新会话')
  await h.watch.tick()                       // 无新增
  assert.deepEqual(h.enqueued, [['old-1'], ['fork-1']], '已在 enrolled 的不重复入队')
})

test('冷会话（live:false）不纳入；变 live（远程唤醒）再纳入', async () => {
  const h = harness([cold('c')])
  await h.watch.tick()
  assert.deepEqual(h.enqueued, [], '冷会话不占标签')
  h.setRecords([rec('c')])                   // 被远程唤醒 ⇒ live
  await h.watch.tick()
  assert.deepEqual(h.enqueued, [['c']], '变 live 后纳入')
  await h.watch.tick()
  assert.deepEqual(h.enqueued, [['c']], '已纳入不重复')
})

test('子代理（origin=subagent）不入队（嵌套展示不占标签）', async () => {
  const h = harness([rec('parent')])
  await h.watch.tick()
  h.setRecords([rec('parent'), rec('sub-1', 'subagent'), rec('fork-1')])
  await h.watch.tick()
  assert.deepEqual(h.enqueued, [['parent'], ['fork-1']], '子代理被跳过，普通会话照常入队')
  await h.watch.tick()
  assert.deepEqual(h.enqueued, [['parent'], ['fork-1']], '子代理永不占标签')
})

test('用户关掉的标签只要会话还在语料就不自动加回（关闭只由用户）', async () => {
  const h = harness([rec('a')])
  await h.watch.tick()
  h.setRecords([rec('a'), rec('b')])
  await h.watch.tick()
  assert.deepEqual(h.enqueued, [['a'], ['b']], 'b 首次入队')
  /* 模拟用户 unmanage(b)：b 仍在宿主语料里（会话没消失），后续拍不得重新入队 */
  await h.watch.tick()
  await h.watch.tick()
  assert.deepEqual(h.enqueued, [['a'], ['b']], 'b 仍在语料 ⇒ 不自动加回')
})

test('enrolled 修剪到当前语料：消失的 id 移出，内存有界；重现再纳入', async () => {
  const h = harness([rec('a')])
  await h.watch.tick()                       // enrolled {a}
  h.setRecords([rec('a'), rec('b')])
  await h.watch.tick()                       // {a,b}, enqueue b
  h.setRecords([rec('b')])                   // a 从语料消失
  await h.watch.tick()                       // enrolled 修剪为 {b}
  assert.deepEqual(h.enqueued, [['a'], ['b']], 'a 消失不触发入队')
  h.setRecords([rec('a'), rec('b')])         // a 重新出现（真·新活动）
  await h.watch.tick()
  assert.deepEqual(h.enqueued, [['a'], ['b'], ['a']], 'a 已不在 enrolled ⇒ 作为新会话入队')
})

test('兼容无 header 包装：直接带 id / sessionId 的活会话记录（无 live 字段视为 live）', async () => {
  const h = harness([{ id: 'live-1' }])
  await h.watch.tick()
  h.setRecords([{ id: 'live-1' }, { sessionId: 'live-2' }])
  await h.watch.tick()
  assert.deepEqual(h.enqueued, [['live-1'], ['live-2']], 'id 与 sessionId 两种形态都识别')
})

test('非法记录安全跳过：空 id / 非字符串 / null 记录', async () => {
  const h = harness([rec('ok')])
  await h.watch.tick()
  h.setRecords([rec('ok'), null, { header: { id: '' } }, { header: { id: 42 } }, rec('good')])
  await h.watch.tick()
  assert.deepEqual(h.enqueued, [['ok'], ['good']], '只收合法字符串 id')
})

test('listSessions 返回非数组 ⇒ 视为空列表，不崩', async () => {
  let records = null
  const enqueued = []
  const watch = createSessionWatch({ listSessions: async () => records, enqueue: (ids) => enqueued.push(ids) })
  await watch.tick()                          // null ⇒ 空
  records = [rec('x')]
  await watch.tick()
  assert.deepEqual(enqueued, [['x']], '非数组后恢复正常差分')
})

test('查询失败容错：本拍吞错不崩，下一拍恢复并纳入', async () => {
  let fail = true
  const enqueued = []
  const watch = createSessionWatch({
    listSessions: async () => { if (fail) throw new Error('host query down'); return [rec('a')] },
    enqueue: (ids) => enqueued.push(ids),
  })
  await watch.tick()                          // 抛错被吞
  assert.deepEqual(enqueued, [], '失败拍不入队')
  fail = false
  await watch.tick()                          // 恢复：live a 纳入
  assert.deepEqual(enqueued, [['a']], '恢复后纳入运行中会话')
  await watch.tick()
  assert.deepEqual(enqueued, [['a']], '无新增不入队')
})

test('busy 防重入：pending 期间第二次 tick 直接返回', async () => {
  let calls = 0
  let resolveList
  const watch = createSessionWatch({
    listSessions: () => { calls += 1; return new Promise((r) => { resolveList = r }) },
    enqueue: () => {},
  })
  const first = watch.tick()                  // 发起，pending
  assert.equal(calls, 1, '发起一次查询')
  await watch.tick()                          // busy ⇒ 立即返回，不再查询
  assert.equal(calls, 1, 'pending 期间防重入')
  resolveList([rec('a')])
  await first
  const second = watch.tick()                 // 完成后允许下一次（新 pending）
  assert.equal(calls, 2, '完成后允许再查询')
  resolveList([rec('a')])
  await second
})

test('stop 后 tick 不再执行（stopped 闸）', async () => {
  const h = harness([rec('a')])
  await h.watch.tick()                        // 纳入 a
  h.watch.stop()
  h.setRecords([rec('a'), rec('b')])
  await h.watch.tick()
  assert.deepEqual(h.enqueued, [['a']], 'stopped ⇒ tick 空转，新会话也不入队')
})

test('start 立即跑首拍纳入；stop 清定时器（fake setInterval，不挂真定时器）', async () => {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  let registered = 0
  let cleared = 0
  let intervalFn = null
  let unrefCalled = false
  globalThis.setInterval = (fn, ms) => { registered += 1; intervalFn = fn; assert.equal(ms, HOST_WATCH_INTERVAL_MS, '周期=5000'); return { unref() { unrefCalled = true } } }
  globalThis.clearInterval = () => { cleared += 1 }
  try {
    const h = harness([rec('x')])
    h.watch.start()
    assert.equal(registered, 1, 'start 挂一个周期定时器')
    assert.equal(unrefCalled, true, '定时器 unref（不吊住进程）')
    await new Promise((r) => setImmediate(r))  // 让 start 的即时首拍落定（纳入 x）
    assert.deepEqual(h.enqueued, [['x']], 'start 首拍即纳入运行中会话')
    h.setRecords([rec('x'), rec('y')])
    intervalFn()                               // 模拟一个周期拍
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(h.enqueued, [['x'], ['y']], '周期拍把新会话入队')
    h.watch.start()                            // 重复 start 不叠加定时器
    assert.equal(registered, 1, '已有定时器 ⇒ start 幂等')
    h.watch.stop()
    assert.equal(cleared, 1, 'stop 清定时器')
    h.setRecords([rec('x'), rec('y'), rec('z')])
    await h.watch.tick()
    assert.deepEqual(h.enqueued, [['x'], ['y']], 'stop 后不再入队')
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
})