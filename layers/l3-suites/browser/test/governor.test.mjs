/**
 * 礼貌调度器单测：假时钟 + 假睡眠，确定性验证间隔/并发/退避/限速四条规则。
 * 不拉浏览器。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createGovernor, hostOf, GOVERNOR_DEFAULTS } from '../src/mcp/governor.mjs'

/* 假时钟：sleep 直接推进 now，记录每次睡眠时长。 */
function fakeClock() {
  let t = 100000
  const sleeps = []
  return {
    now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms },
    advance: (ms) => { t += ms },
    sleeps,
    get t() { return t },
  }
}

const cfg = (over = {}) => ({ polite: true, navGapMs: 900, navGapJitterMs: 0, maxConcurrentNav: 2, actionRate: 8, backoffBaseMs: 4000, backoffMaxMs: 60000, ...over })
const fresh = (over = {}, deps = {}) => createGovernor(cfg(over), { shared: { hosts: new Map(), inflight: 0 }, rng: () => 0.5, ...deps })

test('hostOf: 取主机小写，坏 URL 返回空', () => {
  assert.equal(hostOf('https://WWW.Taobao.com/x'), 'www.taobao.com')
  assert.equal(hostOf('not a url'), '')
  assert.equal(hostOf(''), '')
})

test('默认值冻结且齐全', () => {
  assert.equal(GOVERNOR_DEFAULTS.polite, true)
  assert.equal(GOVERNOR_DEFAULTS.navGapMs, 900)
  assert.equal(GOVERNOR_DEFAULTS.maxConcurrentNav, 2)
  assert.equal(GOVERNOR_DEFAULTS.actionRate, 8)
})

test('同主机两次导航：第二次必须等满间隔', async () => {
  const clock = fakeClock()
  const gov = fresh({}, { now: clock.now, sleep: clock.sleep })
  const a = await gov.acquireNav('https://a.com/1')
  gov.releaseNav(a)
  clock.advance(100)   /* 只过 100ms，不足 900 */
  const b = await gov.acquireNav('https://a.com/2')
  gov.releaseNav(b)
  assert.equal(b.waitedMs, 800)   /* 900 - 100 */
  assert.ok(clock.sleeps.includes(800))
})

test('不同主机互不间隔', async () => {
  const clock = fakeClock()
  const gov = fresh({}, { now: clock.now, sleep: clock.sleep })
  const a = await gov.acquireNav('https://a.com/1'); gov.releaseNav(a)
  const b = await gov.acquireNav('https://b.com/1'); gov.releaseNav(b)
  assert.equal(b.waitedMs, 0)
})

test('间隔带抖动：rng 决定额外等待', async () => {
  const clock = fakeClock()
  const gov = fresh({ navGapJitterMs: 400 }, { now: clock.now, sleep: clock.sleep, rng: () => 0.5 })
  const a = await gov.acquireNav('https://a.com/1'); gov.releaseNav(a)
  const b = await gov.acquireNav('https://a.com/2'); gov.releaseNav(b)
  assert.equal(b.waitedMs, 900 + 200)   /* jitter = floor(0.5*400)=200 */
})

test('并发上限：第三个导航等前两个释放', async () => {
  const clock = fakeClock()
  const gov = fresh({ navGapMs: 0 }, { now: clock.now, sleep: clock.sleep })
  const a = await gov.acquireNav('https://a.com/1')
  const b = await gov.acquireNav('https://b.com/1')
  let cDone = false
  const cP = gov.acquireNav('https://c.com/1').then((s) => { cDone = true; return s })
  await clock.sleep(0)   /* 让出微任务/定时器一轮 */
  assert.equal(cDone, false)
  gov.releaseNav(a)
  const c = await cP
  assert.equal(cDone, true)
  gov.releaseNav(b); gov.releaseNav(c)
  assert.equal(gov.stats().inflight, 0)
})

test('429 触发指数退避：下一次导航等到退避结束', async () => {
  const clock = fakeClock()
  const gov = fresh({ navGapMs: 0 }, { now: clock.now, sleep: clock.sleep })
  const a = await gov.acquireNav('https://a.com/1')
  gov.reportNav(a, { status: 429 })
  gov.releaseNav(a)
  const b = await gov.acquireNav('https://a.com/2')
  gov.releaseNav(b)
  assert.equal(b.waitedMs, 4000)   /* base * 2^0 */
  assert.equal(gov.stats().backoffs, 1)
  assert.equal(gov.stats().throttledNavs, 1)
})

test('连续风险退避翻倍且封顶', async () => {
  const clock = fakeClock()
  const gov = fresh({ navGapMs: 0, backoffMaxMs: 10000 }, { now: clock.now, sleep: clock.sleep })
  for (let i = 0; i < 4; i++) {
    const s = await gov.acquireNav('https://a.com/x')
    gov.reportNav(s, { challenge: true })
    gov.releaseNav(s)
  }
  const st = gov.stats().hosts['a.com']
  assert.equal(st.level, 4)
  /* 第 4 次后 level=4 → delay=min(4000*8,10000)=10000 */
  assert.equal(st.backoffMs, 10000)
})

test('干净成功让退避级回落', async () => {
  const clock = fakeClock()
  const gov = fresh({ navGapMs: 0 }, { now: clock.now, sleep: clock.sleep })
  let s = await gov.acquireNav('https://a.com/1'); gov.reportNav(s, { status: 429 }); gov.releaseNav(s)
  s = await gov.acquireNav('https://a.com/2'); gov.reportNav(s, { status: 200 }); gov.releaseNav(s)
  assert.equal(gov.stats().hosts['a.com'], undefined)   /* level 回 0 不再列出 */
})

test('登录墙/人机验证也算风险信号', async () => {
  const clock = fakeClock()
  const gov = fresh({ navGapMs: 0 }, { now: clock.now, sleep: clock.sleep })
  let s = await gov.acquireNav('https://a.com/1'); gov.reportNav(s, { login: true }); gov.releaseNav(s)
  assert.equal(gov.stats().backoffs, 1)
  s = await gov.acquireNav('https://a.com/2'); gov.reportNav(s, { challenge: true }); gov.releaseNav(s)
  assert.equal(gov.stats().backoffs, 2)
})

test('withNavigation: 异常也释放并发槽，且不算风险', async () => {
  const clock = fakeClock()
  const gov = fresh({ navGapMs: 0 }, { now: clock.now, sleep: clock.sleep })
  await assert.rejects(gov.withNavigation('https://a.com/1', async () => { throw new Error('boom') }))
  assert.equal(gov.stats().inflight, 0)
  assert.equal(gov.stats().backoffs, 0)
})

test('withNavigation: classify 提取风险并回报', async () => {
  const clock = fakeClock()
  const gov = fresh({ navGapMs: 0 }, { now: clock.now, sleep: clock.sleep })
  const out = await gov.withNavigation('https://a.com/1', async () => ({ __risk: { status: 503 } }), (o) => o.__risk)
  assert.deepEqual(out, { __risk: { status: 503 } })
  assert.equal(gov.stats().backoffs, 1)
})

test('动作限速：1 秒内超 rate 才插等待，单动作不等待', async () => {
  const clock = fakeClock()
  const gov = fresh({ actionRate: 3 }, { now: clock.now, sleep: clock.sleep })
  assert.equal(await gov.paceAction(), 0)
  assert.equal(await gov.paceAction(), 0)
  assert.equal(await gov.paceAction(), 0)
  const w = await gov.paceAction()   /* 第 4 个：等最旧出窗 */
  assert.equal(w, 1000)
  assert.equal(gov.stats().actionWaits, 1)
})

test('polite=false 全关：不间隔不限速不退避', async () => {
  const clock = fakeClock()
  const gov = fresh({ polite: false }, { now: clock.now, sleep: clock.sleep })
  const a = await gov.acquireNav('https://a.com/1'); gov.reportNav(a, { status: 429 }); gov.releaseNav(a)
  const b = await gov.acquireNav('https://a.com/2'); gov.releaseNav(b)
  assert.equal(b.waitedMs, 0)
  assert.equal(gov.stats().backoffs, 0)
  for (let i = 0; i < 20; i++) assert.equal(await gov.paceAction(), 0)
})

test('navGapMs=0 / actionRate=0 / maxConcurrentNav=0 各自禁用', async () => {
  const clock = fakeClock()
  const gov = fresh({ navGapMs: 0, actionRate: 0, maxConcurrentNav: 0 }, { now: clock.now, sleep: clock.sleep })
  const slots = []
  for (let i = 0; i < 5; i++) slots.push(await gov.acquireNav('https://a.com/' + i))
  for (const s of slots) assert.equal(s.waitedMs, 0)
  for (const s of slots) gov.releaseNav(s)
  for (let i = 0; i < 20; i++) assert.equal(await gov.paceAction(), 0)
})

test('跨引擎共享：两个 governor 共用一份主机状态', async () => {
  const clock = fakeClock()
  const shared = { hosts: new Map(), inflight: 0 }
  const g1 = createGovernor(cfg(), { shared, now: clock.now, sleep: clock.sleep, rng: () => 0 })
  const g2 = createGovernor(cfg(), { shared, now: clock.now, sleep: clock.sleep, rng: () => 0 })
  const a = await g1.acquireNav('https://a.com/1'); g1.releaseNav(a)
  const b = await g2.acquireNav('https://a.com/2'); g2.releaseNav(b)
  assert.equal(b.waitedMs, 900)   /* 另一会话也受同一间隔约束 */
})
