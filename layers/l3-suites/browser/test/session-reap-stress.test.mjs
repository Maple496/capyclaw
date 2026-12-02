/**
 * 会话引擎资源回收的压力/竞态测试（session-engines.mjs 稳定性加固回归）。
 * 注入假引擎工厂（不拉真浏览器），覆盖：
 *   - reap 重入守卫（并发巡检不重复挂起）
 *   - 空闲回收二次复检（扫描后来了新动作 / 有人开始看帧 → 不挂起）
 *   - closeAll drain（停服 await 期间新建的引擎也被挂起）+ 并发 closeAll 共享 drain
 *   - closeAll 后仍可重建（既有语义保留）
 *   - 多会话 LRU 压力（running 收敛到上限、被观看的引擎受保护）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createSessionEngines } from '../src/server/session-engines.mjs'

function tmpHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-reap-stress-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/* 假引擎：可配置 running/watching/lastActivity，suspend 可延时（制造 await 窗口）。 */
function fakeEngine({ running = true, watching = 0, lastActivity = Date.now(), suspendDelay = 0 } = {}) {
  const state = { running, watching, lastActivity, suspended: 0, closed: 0, suspendArgs: [] }
  return {
    state,
    status() { return { running: state.running, watching: state.watching, lastActivity: state.lastActivity, tabs: [], restorable: true } },
    async suspend(arg) {
      state.suspendArgs.push(arg)
      if (suspendDelay > 0) await new Promise((r) => setTimeout(r, suspendDelay))
      state.suspended += 1
      state.running = false
      return { suspended: true }
    },
    async close() { state.closed += 1; state.running = false },
  }
}

const NO_IDLE_LRU = { idleTimeoutMs: 0, maxRunningEngines: 0, reapIntervalMs: 60000 }

test('reap 重入守卫：并发巡检不重复挂起同一引擎', async (t) => {
  const home = tmpHome(t)
  const engines = []
  const se = createSessionEngines({
    hostDir: home,
    config: { idleTimeoutMs: 100, maxRunningEngines: 0, reapIntervalMs: 60000 },
    createEngine: async () => { const e = fakeEngine({ lastActivity: Date.now() - 5000, suspendDelay: 25 }); engines.push(e); return e },
  })
  await se.forSession('s1')
  await se.forSession('s2')
  /* 三次并发巡检：只有第一次真正执行，其余被重入守卫挡回。 */
  await Promise.all([se.reapNow(), se.reapNow(), se.reapNow()])
  assert.equal(engines[0].state.suspended, 1, 's1 只被挂起一次')
  assert.equal(engines[1].state.suspended, 1, 's2 只被挂起一次')
  await se.closeAll()
})

test('空闲回收二次复检：扫描后来了新动作 → 不挂起', async (t) => {
  const home = tmpHome(t)
  let reads = 0
  const e = {
    suspended: 0,
    status() {
      reads += 1
      /* 第一次（扫描）读到陈旧 lastActivity=空闲；第二次（挂起前复检）读到刚活动过。 */
      return { running: true, watching: 0, lastActivity: reads === 1 ? Date.now() - 5000 : Date.now(), tabs: [] }
    },
    async suspend() { this.suspended += 1; return { suspended: true } },
  }
  const se = createSessionEngines({
    hostDir: home,
    config: { idleTimeoutMs: 100, maxRunningEngines: 0, reapIntervalMs: 60000 },
    createEngine: async () => e,
  })
  await se.forSession('s1')
  await se.reapNow()
  assert.equal(e.suspended, 0, '复检发现刚活动过 → 跳过挂起，避免把正在用的浏览器挂起')
  await se.closeAll()
})

test('空闲回收二次复检：期间有人开始看帧 → 不挂起', async (t) => {
  const home = tmpHome(t)
  let reads = 0
  const e = {
    suspended: 0,
    status() {
      reads += 1
      return { running: true, watching: reads === 1 ? 0 : 1, lastActivity: Date.now() - 5000, tabs: [] }
    },
    async suspend() { this.suspended += 1; return { suspended: true } },
  }
  const se = createSessionEngines({
    hostDir: home,
    config: { idleTimeoutMs: 100, maxRunningEngines: 0, reapIntervalMs: 60000 },
    createEngine: async () => e,
  })
  await se.forSession('s1')
  await se.reapNow()
  assert.equal(e.suspended, 0, '复检发现有人在看 → 跳过挂起')
  await se.closeAll()
})

test('空闲回收把 ifIdleMs 传给引擎，供其在动作队列里三次复检', async (t) => {
  const home = tmpHome(t)
  const engines = []
  const se = createSessionEngines({
    hostDir: home,
    config: { idleTimeoutMs: 1234, maxRunningEngines: 0, reapIntervalMs: 60000 },
    createEngine: async () => { const e = fakeEngine({ lastActivity: Date.now() - 50000 }); engines.push(e); return e },
  })
  await se.forSession('s1')
  await se.reapNow()
  assert.equal(engines[0].state.suspended, 1)
  assert.deepEqual(engines[0].state.suspendArgs[0], { ifIdleMs: 1234 }, '空闲回收携带 ifIdleMs 让引擎入队后再复检')
  await se.closeAll()
})

test('closeAll drain：停服 await 期间新建的引擎也被挂起', async (t) => {
  const home = tmpHome(t)
  const created = []
  const se = createSessionEngines({
    hostDir: home,
    config: NO_IDLE_LRU,
    createEngine: async () => { const e = fakeEngine({ suspendDelay: 30 }); created.push(e); return e },
  })
  await se.forSession('a')                 /* a 就绪 */
  const closing = se.closeAll()            /* 第 1 轮：快照 [a]、清缓存、await suspend(a)（30ms 窗口） */
  await se.forSession('b')                 /* 窗口期内 b 被创建进缓存 */
  await closing
  assert.equal(created[0].state.suspended, 1, 'a 被挂起')
  assert.equal(created[1].state.suspended, 1, 'drain 下一轮把窗口期新建的 b 也挂起（停服不漏）')
  assert.deepEqual(se.sessions(), [], 'drain 结束后缓存为空')
})

test('并发 closeAll 共享同一次 drain（不重复挂起）', async (t) => {
  const home = tmpHome(t)
  const created = []
  const se = createSessionEngines({
    hostDir: home,
    config: NO_IDLE_LRU,
    createEngine: async () => { const e = fakeEngine({ suspendDelay: 20 }); created.push(e); return e },
  })
  await se.forSession('a')
  const p1 = se.closeAll()
  const p2 = se.closeAll()
  assert.equal(p1, p2, '并发 closeAll 返回同一个 Promise')
  await Promise.all([p1, p2])
  assert.equal(created[0].state.suspended, 1, '只挂起一次')
})

test('closeAll 后再请求重建新引擎（保留既有语义，不复用已挂起的）', async (t) => {
  const home = tmpHome(t)
  const created = []
  const se = createSessionEngines({
    hostDir: home,
    config: NO_IDLE_LRU,
    createEngine: async () => { const e = fakeEngine(); created.push(e); return e },
  })
  const first = await se.forSession('a')
  await se.closeAll()
  assert.equal(first.state.suspended, 1)
  const second = await se.forSession('a')
  assert.notEqual(second, first, 'closeAll 后重建了新引擎')
  assert.equal(created.length, 2)
  assert.equal(second.state.running, true)
  await se.closeAll()
})

test('多会话 LRU 压力：running 数收敛到上限，最久未用的被挂起', async (t) => {
  const home = tmpHome(t)
  const engines = []
  const se = createSessionEngines({
    hostDir: home,
    config: { idleTimeoutMs: 0, maxRunningEngines: 5, reapIntervalMs: 60000 },
    createEngine: async () => {
      /* 越早创建的 lastActivity 越旧（s0 最旧，s19 最新）。 */
      const e = fakeEngine({ lastActivity: Date.now() - (20 - engines.length) * 1000 })
      engines.push(e)
      return e
    },
  })
  for (let i = 0; i < 20; i += 1) await se.forSession(`s${i}`)
  await se.reapNow()
  const running = engines.filter((e) => e.state.running).length
  const suspended = engines.filter((e) => e.state.suspended > 0).length
  assert.equal(running, 5, `20 个 running 应收敛到上限 5（实际 ${running}）`)
  assert.equal(suspended, 15, '最旧的 15 个被挂起')
  /* 最新的 5 个（s15..s19）保留。 */
  for (let i = 15; i < 20; i += 1) assert.equal(engines[i].state.running, true, `s${i} 应保留`)
  for (let i = 0; i < 15; i += 1) assert.equal(engines[i].state.running, false, `s${i} 应被挂起`)
  await se.closeAll()
})

test('LRU 压力：被观看的引擎即使最旧也不挂起', async (t) => {
  const home = tmpHome(t)
  const engines = []
  const se = createSessionEngines({
    hostDir: home,
    config: { idleTimeoutMs: 0, maxRunningEngines: 3, reapIntervalMs: 60000 },
    createEngine: async () => {
      const idx = engines.length
      /* 最旧的 two 个正在被观看（watching=1），LRU 必须跳过它们。 */
      const e = fakeEngine({ watching: idx < 2 ? 1 : 0, lastActivity: Date.now() - (8 - idx) * 1000 })
      engines.push(e)
      return e
    },
  })
  for (let i = 0; i < 8; i += 1) await se.forSession(`s${i}`)
  await se.reapNow()
  assert.equal(engines[0].state.running, true, '被观看的最旧引擎不挂起')
  assert.equal(engines[1].state.running, true, '被观看的次旧引擎不挂起')
  assert.equal(engines[0].state.suspended, 0)
  assert.equal(engines[1].state.suspended, 0)
  const running = engines.filter((e) => e.state.running).length
  assert.equal(running, 3, '挂起 5 个未被观看的，剩 3 个（2 被观看 + 1 最新）')
  await se.closeAll()
})

test('创建失败不缓存坏结果：瞬态错误后可重试（压力重试）', async (t) => {
  const home = tmpHome(t)
  let calls = 0
  const se = createSessionEngines({
    hostDir: home,
    config: NO_IDLE_LRU,
    createEngine: async () => {
      calls += 1
      if (calls < 3) throw new Error('瞬态创建失败')
      return fakeEngine()
    },
  })
  await assert.rejects(() => se.forSession('a'))
  await assert.rejects(() => se.forSession('a'))
  const e = await se.forSession('a')   /* 第三次成功 */
  assert.equal(e.state.running, true)
  assert.equal(calls, 3, '失败不被固化，可重试')
  await se.closeAll()
})

test('大量会话 churn：创建→回收→重建循环后无残留 running', async (t) => {
  const home = tmpHome(t)
  const engines = []
  const se = createSessionEngines({
    hostDir: home,
    config: { idleTimeoutMs: 50, maxRunningEngines: 4, reapIntervalMs: 60000 },
    createEngine: async () => { const e = fakeEngine({ lastActivity: Date.now() - 1000 }); engines.push(e); return e },
  })
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < 10; i += 1) await se.forSession(`r${round}s${i}`)
    await se.reapNow()
    const running = engines.filter((e) => e.state.running).length
    assert.ok(running <= 4, `第 ${round} 轮回收后 running=${running} 应 <= 4`)
  }
  await se.closeAll()
  const runningAfter = engines.filter((e) => e.state.running).length
  assert.equal(runningAfter, 0, 'closeAll 后所有引擎都已释放，无僵尸')
  assert.deepEqual(se.sessions(), [])
})
