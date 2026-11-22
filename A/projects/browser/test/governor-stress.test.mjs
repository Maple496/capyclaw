/**
 * 礼貌调度器压力/竞态/资源回收测试（governor.mjs 的稳定性加固回归）。
 * 覆盖：并发占槽原子性（inflight 不超上限）、同主机并发排队（不再同时发）、
 *       hosts Map 的 TTL 修剪（长运行不无界增长）、释放幂等、异常不泄漏槽。
 * 时钟/睡眠/随机注入，确定性单测；并发形状用真实计时器忠实建模。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createGovernor } from '../src/mcp/governor.mjs'

/* 假时钟：sleep 推进时间并让出事件循环（setImmediate），供非并发形状确定性推进。 */
function fakeClock(start = 1000) {
  let t = start
  const sleeps = []
  return {
    now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; await new Promise((r) => setImmediate(r)) },
    advance: (ms) => { t += ms },
    sleeps,
    get t() { return t },
  }
}

function freshShared() { return { hosts: new Map(), inflight: 0 } }

async function waitFor(cond, timeout = 4000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor 超时')
    await new Promise((r) => setTimeout(r, 5))
  }
}

test('并发压力：任意时刻 inflight 不超 maxConcurrentNav（原子占槽）', async () => {
  const shared = freshShared()
  const clock = fakeClock()
  const maxNav = 3
  const gov = createGovernor(
    { navGapMs: 0, navGapJitterMs: 0, maxConcurrentNav: maxNav, hostTtlMs: 0 },
    { shared, now: clock.now, sleep: clock.sleep, rng: () => 0 },
  )
  let running = 0
  let peak = 0
  let violations = 0
  const gates = []
  const N = 15
  const tasks = Array.from({ length: N }, (_, i) => gov.withNavigation(`https://h${i}.example/`, async () => {
    running += 1
    peak = Math.max(peak, running)
    if (shared.inflight > maxNav) violations += 1
    /* 占住槽，等测试放行——制造真实并发压力。 */
    await new Promise((res) => gates.push(res))
    running -= 1
    return { status: 200 }
  }))
  await waitFor(() => running === maxNav)
  assert.equal(shared.inflight, maxNav, '稳定后恰有 maxNav 个在飞')
  /* 泵：不断放行已占槽的导航，让排队的补位，直到全部完成。 */
  let settled = false
  const done = Promise.all(tasks).then(() => { settled = true })
  const deadline = Date.now() + 6000
  while (!settled) {
    while (gates.length) gates.shift()()
    if (Date.now() > deadline) throw new Error('并发泵超时')
    await new Promise((r) => setTimeout(r, 5))
  }
  await done
  assert.equal(violations, 0, '任何时刻 inflight 都不应超过上限（旧实现 check 与 +1 之间有 await 会 overshoot）')
  assert.equal(peak, maxNav, '峰值并发恰为上限')
  assert.equal(shared.inflight, 0, '全部释放后归零')
  assert.equal(running, 0)
})

test('同主机并发导航被排队：发起时刻严格递增且总跨度 >= (N-1)*gap', async () => {
  /* 用注入的假时钟确定性建模（真实 Windows 计时器粒度粗，单次 sleep 会过冲，
     不适合逐间隔断言）。原子预订保证：发起时刻严格递增、绝不并发同发，总跨度有下界。
     旧实现 check 与写 lastStart 之间有 await，并发同主机会读到同一 lastStart 同时发。 */
  const shared = freshShared()
  const clock = fakeClock()
  const gap = 900
  const gov = createGovernor(
    { navGapMs: gap, navGapJitterMs: 0, maxConcurrentNav: 0, hostTtlMs: 0 },
    { shared, now: clock.now, sleep: clock.sleep, rng: () => 0 },
  )
  const fires = []
  const N = 5
  await Promise.all(Array.from({ length: N }, () =>
    gov.acquireNav('https://same.example/').then((slot) => { fires.push(clock.t); gov.releaseNav(slot) })))
  assert.equal(fires.length, N)
  /* 原子预订的确定性签名：假时钟同步推进，每个排队请求都基于上一个预订再等满一个 gap，
     故 N-1 次等待各为 gap；最终 lastStart 落在 t0+(N-1)*gap（N 个互不相同的未来预订）。
     旧实现 check 与写 lastStart 之间有 await，并发同主机请求会读到同一个 lastStart、
     塌缩成单一预订值并同时发。 */
  assert.deepEqual(clock.sleeps, [gap, gap, gap, gap], '每个排队请求都等满一个 gap，绝不并发同发')
  const st = shared.hosts.get('same.example')
  assert.equal(st.lastStart, 1000 + (N - 1) * gap, '最后一次预订落在 t0+(N-1)*gap，证明 N 个互不相同的预订')
})

test('hosts Map 有界：TTL 修剪闲置主机条目', async () => {
  const shared = freshShared()
  const clock = fakeClock()
  const gov = createGovernor(
    { navGapMs: 0, navGapJitterMs: 0, maxConcurrentNav: 0, hostTtlMs: 1000 },
    { shared, now: clock.now, sleep: clock.sleep, rng: () => 0 },
  )
  for (let i = 0; i < 40; i += 1) {
    const s = await gov.acquireNav(`https://h${i}.example/`)
    gov.releaseNav(s)
  }
  assert.equal(shared.hosts.size, 40, '访问过的主机都记了一条')
  clock.advance(1500)   /* 全部条目都超过 TTL */
  gov.stats()           /* snapshot 触发修剪 */
  assert.equal(shared.hosts.size, 0, '闲置主机全部被修剪，Map 不随域名数无界增长')
})

test('TTL 修剪保留退避中的主机，只删真正闲置的', async () => {
  const shared = freshShared()
  const clock = fakeClock()
  const gov = createGovernor(
    { navGapMs: 0, navGapJitterMs: 0, maxConcurrentNav: 0, hostTtlMs: 1000, backoffBaseMs: 4000, backoffMaxMs: 60000 },
    { shared, now: clock.now, sleep: clock.sleep, rng: () => 0 },
  )
  const sA = await gov.acquireNav('https://a.example/')
  gov.reportNav(sA, { status: 429 })   /* a 进入退避（level>0） */
  gov.releaseNav(sA)
  const sB = await gov.acquireNav('https://b.example/')   /* b 只是正常访问 */
  gov.releaseNav(sB)
  clock.advance(1500)   /* > TTL 1000，但 < 退避 4000 */
  gov.stats()
  assert.ok(shared.hosts.has('a.example'), '退避中的主机必须保留（否则退避状态丢失会立刻再撞墙）')
  assert.ok(!shared.hosts.has('b.example'), '闲置主机被修剪')
})

test('hostTtlMs:0 关闭修剪（保留旧行为可选）', async () => {
  const shared = freshShared()
  const clock = fakeClock()
  const gov = createGovernor(
    { navGapMs: 0, navGapJitterMs: 0, maxConcurrentNav: 0, hostTtlMs: 0 },
    { shared, now: clock.now, sleep: clock.sleep, rng: () => 0 },
  )
  for (let i = 0; i < 30; i += 1) {
    const s = await gov.acquireNav(`https://h${i}.example/`)
    gov.releaseNav(s)
  }
  clock.advance(100000)
  gov.stats()
  assert.equal(shared.hosts.size, 30, '0 = 不修剪')
})

test('长时间运行 hosts Map 不无界增长（500 主机 churn 压力）', async () => {
  const shared = freshShared()
  const clock = fakeClock()
  const gov = createGovernor(
    { navGapMs: 0, navGapJitterMs: 0, maxConcurrentNav: 0, hostTtlMs: 1000 },
    { shared, now: clock.now, sleep: clock.sleep, rng: () => 0 },
  )
  let maxSize = 0
  for (let i = 0; i < 500; i += 1) {
    const s = await gov.acquireNav(`https://site${i}.example/`)
    gov.releaseNav(s)
    clock.advance(50)              /* 每 50ms 访问一个新主机 */
    if (i % 10 === 0) gov.stats()  /* 周期性修剪 */
    maxSize = Math.max(maxSize, shared.hosts.size)
  }
  gov.stats()
  /* TTL 1000ms、每 50ms 一个 → 窗口内约 20 个；峰值应远小于 500。 */
  assert.ok(maxSize <= 40, `hosts 峰值 ${maxSize} 应有界（TTL 窗口内），不随访问总量增长`)
  assert.ok(shared.hosts.size <= 25, `最终修剪后只剩窗口内的 ${shared.hosts.size} 个`)
})

test('releaseNav 幂等：重复释放不把 inflight 打成负数', async () => {
  const shared = freshShared()
  const gov = createGovernor(
    { navGapMs: 0, maxConcurrentNav: 0 },
    { shared, now: () => 0, sleep: async () => {}, rng: () => 0 },
  )
  const s = await gov.acquireNav('https://x.example/')
  assert.equal(shared.inflight, 1)
  gov.releaseNav(s)
  gov.releaseNav(s)
  gov.releaseNav(s)
  assert.equal(shared.inflight, 0, '重复释放被忽略，inflight 不为负')
})

test('并发异常导航后 inflight 归零（槽不泄漏）', async () => {
  const shared = freshShared()
  const clock = fakeClock()
  const gov = createGovernor(
    { navGapMs: 0, navGapJitterMs: 0, maxConcurrentNav: 4, hostTtlMs: 0 },
    { shared, now: clock.now, sleep: clock.sleep, rng: () => 0 },
  )
  const tasks = Array.from({ length: 30 }, (_, i) =>
    gov.withNavigation(`https://e${i}.example/`, async () => { throw new Error('boom') }).catch(() => {}))
  await Promise.all(tasks)
  assert.equal(shared.inflight, 0, '导航抛错也保证释放槽，30 次并发异常后归零')
})

test('退避期间的新导航等到退避结束（不继续撞墙）', async () => {
  const shared = freshShared()
  const clock = fakeClock()
  const gov = createGovernor(
    { navGapMs: 0, navGapJitterMs: 0, maxConcurrentNav: 0, hostTtlMs: 0, backoffBaseMs: 4000, backoffMaxMs: 60000 },
    { shared, now: clock.now, sleep: clock.sleep, rng: () => 0 },
  )
  const s1 = await gov.acquireNav('https://wall.example/')
  gov.reportNav(s1, { status: 429 })   /* 退避到 now+4000 */
  gov.releaseNav(s1)
  const before = clock.t
  const s2 = await gov.acquireNav('https://wall.example/')
  gov.releaseNav(s2)
  assert.ok(clock.t - before >= 4000, `退避期间的新导航应等到退避结束（实际推进 ${clock.t - before}ms）`)
})
