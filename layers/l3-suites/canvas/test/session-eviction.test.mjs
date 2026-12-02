/**
 * 会话存储缓存「空闲 TTL 驱逐」专项回归（canvas）。
 *
 * 修复前的坏：cache 只增不减（内存随会话数无界），影子对账 reconcileShadow 每 5s 用
 * forSession(sid).get() 复活每个会话；且 readSeed 用 cache.size===0 判「首个会话」，
 * 驱逐清空 cache 后会把全局旧稿误重 seed 给新会话。这里直接 import src 断言：
 *   1) 空闲到期驱逐；活跃/挂 watcher/持续被写的不驱逐；
 *   2) 驱逐前排空写队列并落盘，重建不丢未落盘写；
 *   3) 驱逐后 sessions() 仍列出、reconcileInfo 仍对账得到（不复活、不刷 idle 钟）；
 *   4) 单实例：排空期间被复用 → 同一实例且放弃驱逐；
 *   5) 定时器可卸载；
 *   6) 驱逐清空 cache 后，全局旧稿不会被误重 seed 给新会话（_created 单调）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  SessionStores,
  IDLE_TTL_MS,
  EVICT_INTERVAL_MS,
} from '../src/server/store/sessions.mjs'

const SID_A = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const SID_B = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function withStores(fn, opts = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'canvas-evict-'))
  const stores = new SessionStores({
    hostDir: dir,
    sessionsHome: path.join(dir, 'sessions'),
    autoEvict: false,
    idleTtlMs: 40,
    ...opts,
  })
  try {
    return await fn(stores, dir)
  } finally {
    stores.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}

const makeIdle = (stores, key) => stores._lastUsed.set(key, Date.now() - 10000)
/* canvas 空文档（EMPTY_DOC=createSessionState({})）没有 .doc 键，要等编辑器首次 /state
   推送才出现；测试里先初始化 .doc={header,main,footer} 再写，模拟首推后的形态。 */
const content = (store) => { const d = store.get(); if (!d.doc) d.doc = { header: [], main: [], footer: [] }; return d.doc }
const addBlock = (store) => { content(store).main.push({ type: 'paragraph', text: '一段内容' }); store._save() }

test('常量默认值：空闲 5 分钟、巡检 60 秒', () => {
  assert.equal(IDLE_TTL_MS, 5 * 60 * 1000)
  assert.equal(EVICT_INTERVAL_MS, 60 * 1000)
})

test('空闲到期的实例被驱逐（真实计时）', async () => {
  await withStores(async (stores) => {
    stores.forSession(SID_A)
    assert.ok(stores.cache.has(SID_A))
    await sleep(60) // idleTtlMs=40
    assert.equal(await stores.evictIdleNow(), 1)
    assert.ok(!stores.cache.has(SID_A))
  }, { idleTtlMs: 40 })
})

test('最近用过的不驱逐；空闲的才驱逐', async () => {
  await withStores(async (stores) => {
    stores.forSession(SID_A)
    stores.forSession(SID_B)
    makeIdle(stores, SID_A)
    assert.equal(await stores.evictIdleNow(), 1)
    assert.ok(!stores.cache.has(SID_A))
    assert.ok(stores.cache.has(SID_B))
  })
})

test('挂着长轮询 watcher 的不驱逐；退订后可驱逐', async () => {
  await withStores(async (stores) => {
    const store = stores.forSession(SID_A)
    const off = store.subscribe(() => {})
    assert.equal(store._waiters.size, 1)
    makeIdle(stores, SID_A)
    assert.equal(await stores.evictIdleNow(), 0)
    assert.ok(stores.cache.has(SID_A))
    off()
    assert.equal(await stores.evictIdleNow(), 1)
    assert.ok(!stores.cache.has(SID_A))
  })
})

test('持续被写（写队列不空）的不驱逐；停写后可驱逐', async () => {
  await withStores(async (stores) => {
    const store = stores.forSession(SID_A)
    let writing = true
    const writeLoop = () => store.enqueue(async () => {
      await sleep(2)
      content(store).main = [{ type: 'paragraph', text: '持续写' }]
      store._save()
      if (writing) writeLoop()
    })
    writeLoop()
    makeIdle(stores, SID_A)
    assert.equal(await stores.evictIdleNow(), 0)
    assert.ok(stores.cache.has(SID_A))
    writing = false
    await store._tail
    assert.equal(await stores.evictIdleNow(), 1)
  })
})

test('驱逐前写已落盘；重建实例不丢未落盘（异步排队）写', async () => {
  await withStores(async (stores, dir) => {
    const store = stores.forSession(SID_A)
    const file = store.backend.file
    store.enqueue(() => { content(store).main = [{ type: 'paragraph', text: '排队中的内容' }]; store._save() })
    makeIdle(stores, SID_A)
    assert.equal(await stores.evictIdleNow(), 1)
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.doc.main[0].text, '排队中的内容')
    const rebuilt = stores.forSession(SID_A)
    assert.notEqual(rebuilt, store)
    assert.equal(rebuilt.get().doc.main[0].text, '排队中的内容')
    assert.equal(path.join(dir, 'sessions', SID_A, 'state.json'), file)
  })
})

test('驱逐后 sessions() 仍列得出（含 default，metadata-only）', async () => {
  await withStores(async (stores) => {
    stores.forSession(SID_A)
    stores.forSession(SID_B)
    stores.forSession('default')
    makeIdle(stores, SID_A)
    makeIdle(stores, SID_B)
    makeIdle(stores, 'default')
    assert.equal(await stores.evictIdleNow(), 3)
    assert.deepEqual(stores.sessions().sort(), [SID_A, SID_B, 'default'].sort())
  })
})

test('reconcileInfo：活实例不刷 idle 钟；驱逐后仍对账得到且不复活', async () => {
  await withStores(async (stores) => {
    const store = stores.forSession(SID_A)
    addBlock(store)
    store.get().owner = { id: 'editor-1', ts: Date.now() / 1000, meta: { shadow: false } }
    store._save()
    let info = stores.reconcileInfo(SID_A)
    assert.equal(info.hasContent, true)
    assert.equal(info.ownerLive, true)
    assert.equal(info.ownerShadow, false)
    makeIdle(stores, SID_A)
    stores.reconcileInfo(SID_A)
    assert.equal(await stores.evictIdleNow(), 1, '对账不刷 idle 钟')
    info = stores.reconcileInfo(SID_A)
    assert.ok(info)
    assert.equal(info.hasContent, true)
    assert.equal(info.ownerLive, true)
    assert.ok(!stores.cache.has(SID_A), 'reconcileInfo 不复活实例')
    assert.equal(stores.reconcileInfo('session-never-seen'), null)
  })
})

test('驱逐后影子 owner 旗标按时间自然 stale（不依赖活实例）', async () => {
  await withStores(async (stores) => {
    const store = stores.forSession(SID_A)
    addBlock(store)
    store.get().owner = { id: 'editor-1', ts: Date.now() / 1000 - 3600, meta: { shadow: true } }
    store._save()
    makeIdle(stores, SID_A)
    await stores.evictIdleNow()
    const info = stores.reconcileInfo(SID_A)
    assert.equal(info.hasContent, true)
    assert.equal(info.ownerLive, false)
    assert.equal(info.ownerShadow, true)
  })
})

test('单实例：驱逐排空期间被复用 → 返回同一实例且放弃本轮驱逐', async () => {
  await withStores(async (stores) => {
    const store = stores.forSession(SID_A)
    makeIdle(stores, SID_A)
    const pending = stores.evictIdleNow()
    const reused = stores.forSession(SID_A)
    assert.equal(reused, store)
    assert.equal(await pending, 0)
    assert.ok(stores.cache.has(SID_A))
  })
})

test('定时器驱动驱逐，dispose 可卸载', async () => {
  await withStores(async (stores) => {
    assert.ok(stores._evictTimer)
    stores.forSession(SID_A)
    await sleep(80) // idleTtlMs=20 / evictIntervalMs=15
    assert.ok(!stores.cache.has(SID_A))
    stores.dispose()
    assert.equal(stores._evictTimer, null)
    assert.equal(stores._disposed, true)
    assert.equal(await stores.evictIdleNow(), 0)
  }, { autoEvict: true, idleTtlMs: 20, evictIntervalMs: 15 })
})

test('驱逐清空 cache 后，全局旧稿不误重 seed 给新会话（_created 单调）', async () => {
  await withStores(async (stores, dir) => {
    /* 拆库前的全局单 store 稿子：只应给第一个会话。 */
    writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ doc: { main: [{ type: 'paragraph', text: '全局旧稿' }] } }), 'utf8')
    const first = stores.forSession(SID_A)
    assert.equal(first.get().doc.main[0].text, '全局旧稿', '首个会话接走全局旧稿')
    makeIdle(stores, SID_A)
    assert.equal(await stores.evictIdleNow(), 1)
    assert.equal(stores.cache.size, 0, 'cache 已被驱逐清空')
    /* 新会话 B：不能因为 cache.size===0 又抄一遍全局旧稿。 */
    const second = stores.forSession(SID_B)
    const secondDoc = second.get().doc
    assert.ok(!secondDoc || !Array.isArray(secondDoc.main) || secondDoc.main.length === 0, '第二个会话不继承全局旧稿（即便 cache 已空）')
  })
})