/**
 * 会话引擎资源回收单测：空闲回收 + LRU 上限 + watching 保护 + 停服挂起。
 * 注入假引擎（带 running/watching/lastActivity/suspend），用 reapNow() 手动触发巡检，
 * 不拉真浏览器、不依赖定时器时序。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createSessionEngines } from '../src/server/session-engines.mjs'

function tmpHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-reap-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/* 假引擎工厂：每个会话一个可控引擎（running/watching/lastActivity 可外部改写）。 */
function reapFactory({ withSuspend = true } = {}) {
  const made = []
  const factory = async ({ hostDir }) => {
    const e = {
      hostDir,
      running: true,
      watching: 0,
      lastActivity: Date.now(),
      suspended: 0,
      closed: 0,
      status() { return { running: this.running, watching: this.watching, lastActivity: this.lastActivity } },
      async close() { this.closed += 1; this.running = false; return { closed: true } },
    }
    if (withSuspend) e.suspend = async function () { this.suspended += 1; this.running = false; return { suspended: true } }
    made.push(e)
    return e
  }
  factory.made = made
  return factory
}

function makeEngines(home, factory, config) {
  return createSessionEngines({
    hostDir: home,
    config: { reapIntervalMs: 60000, ...config },
    createEngine: factory,
  })
}

test('空闲回收：超过 idleTimeoutMs 没人用的引擎被挂起，新鲜的不动', async (t) => {
  const home = tmpHome(t)
  const factory = reapFactory()
  const engines = makeEngines(home, factory, { idleTimeoutMs: 1000, maxRunningEngines: 0 })
  const a = await engines.forSession('aaa')
  const b = await engines.forSession('bbb')
  a.lastActivity = Date.now() - 5000   // 空闲
  b.lastActivity = Date.now()          // 新鲜

  await engines.reapNow()
  assert.equal(a.suspended, 1, '空闲引擎被挂起')
  assert.equal(a.running, false)
  assert.equal(b.suspended, 0, '新鲜引擎不动')
  assert.equal(b.running, true)
  await engines.closeAll()
})

test('watching 保护：有人在看（watching>0）即使空闲也不回收', async (t) => {
  const home = tmpHome(t)
  const factory = reapFactory()
  const engines = makeEngines(home, factory, { idleTimeoutMs: 1000, maxRunningEngines: 0 })
  const a = await engines.forSession('aaa')
  a.lastActivity = Date.now() - 5000
  a.watching = 1

  await engines.reapNow()
  assert.equal(a.suspended, 0, '正在被观看的引擎不回收')
  assert.equal(a.running, true)
  await engines.closeAll()
})

test('idleTimeoutMs:0 且 maxRunningEngines:0 → 完全不回收', async (t) => {
  const home = tmpHome(t)
  const factory = reapFactory()
  const engines = makeEngines(home, factory, { idleTimeoutMs: 0, maxRunningEngines: 0 })
  const a = await engines.forSession('aaa')
  a.lastActivity = Date.now() - 999999

  await engines.reapNow()
  assert.equal(a.suspended, 0)
  assert.equal(a.running, true)
  await engines.closeAll()
})

test('LRU 上限：running 数超限按最久未用挂起到上限', async (t) => {
  const home = tmpHome(t)
  const factory = reapFactory()
  const engines = makeEngines(home, factory, { idleTimeoutMs: 0, maxRunningEngines: 2 })
  const a = await engines.forSession('aaa')
  const b = await engines.forSession('bbb')
  const c = await engines.forSession('ccc')
  const now = Date.now()
  a.lastActivity = now - 3000   // 最旧
  b.lastActivity = now - 2000
  c.lastActivity = now - 1000   // 最新

  await engines.reapNow()
  assert.equal(a.suspended, 1, '最久未用的 a 被挂起')
  assert.equal(b.suspended, 0)
  assert.equal(c.suspended, 0)
  assert.equal(b.running, true)
  assert.equal(c.running, true)
  await engines.closeAll()
})

test('LRU 跳过 watched：受保护的最旧引擎不挂起，改挂较新的可回收引擎', async (t) => {
  const home = tmpHome(t)
  const factory = reapFactory()
  const engines = makeEngines(home, factory, { idleTimeoutMs: 0, maxRunningEngines: 1 })
  const a = await engines.forSession('aaa')
  const b = await engines.forSession('bbb')
  const now = Date.now()
  a.lastActivity = now - 3000
  a.watching = 1                 // 最旧但受保护
  b.lastActivity = now - 1000

  await engines.reapNow()
  assert.equal(a.suspended, 0, '受保护的 a 不挂起')
  assert.equal(a.running, true)
  assert.equal(b.suspended, 1, '改挂可回收的 b 以满足上限')
  await engines.closeAll()
})

test('停服 closeAll 走挂起（保标签日志），并清空缓存与定时器', async (t) => {
  const home = tmpHome(t)
  const factory = reapFactory()
  const engines = makeEngines(home, factory, { idleTimeoutMs: 1000, maxRunningEngines: 6 })
  const a = await engines.forSession('aaa')
  const b = await engines.forSession('bbb')

  await engines.closeAll()
  assert.equal(a.suspended, 1, '停服走 suspend 而非 close')
  assert.equal(b.suspended, 1)
  assert.equal(a.closed, 0)
  assert.equal(b.closed, 0)
  assert.deepEqual(engines.sessions(), [], '缓存已清空')
})

test('兼容旧假引擎：无 suspend 时 closeAll 回落 close', async (t) => {
  const home = tmpHome(t)
  const factory = reapFactory({ withSuspend: false })
  const engines = makeEngines(home, factory, { idleTimeoutMs: 1000, maxRunningEngines: 6 })
  const a = await engines.forSession('aaa')
  a.lastActivity = Date.now() - 5000

  await engines.reapNow()
  assert.equal(a.running, true, '无 suspend 的引擎不被空闲回收（不可挂起）')
  await engines.closeAll()
  assert.equal(a.closed, 1, 'closeAll 回落 close')
})
