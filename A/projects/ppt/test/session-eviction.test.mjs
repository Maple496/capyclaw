/**
 * 会话存储缓存「空闲 TTL 驱逐」专项回归（ppt）。
 *
 * 修复前的坏：cache 只增不减（内存随会话数无界），且影子对账 reconcileShadow 每 5s
 * 用 forSession(sid).get() 把每个会话复活一遍——就算加了驱逐也永远不生效。
 * 这里直接 import src 的 SessionStores，断言：
 *   1) 空闲到期的实例被驱逐；活跃/挂 watcher/持续被写的不驱逐；
 *   2) 驱逐前排空写队列并落盘，重建实例不丢未落盘写；
 *   3) 驱逐后 sessions() 仍列得出、reconcileInfo 仍对账得到（不复活实例、不刷 idle 钟）；
 *   4) 单实例：驱逐排空期间被复用 → 返回同一实例且放弃本轮驱逐；
 *   5) 定时器可卸载（dispose）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  SessionStores,
  IDLE_TTL_MS,
  EVICT_INTERVAL_MS,
  DEFAULT_SESSION,
} from '../src/server/store/sessions.mjs'

const SID_A = 'session-6624299d-89cb-4d9e-9a7c-bd5622eafef6'
const SID_B = 'session-11112222-aaaa-bbbb-cccc-333344445555'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* 默认关自动定时器（测试手动 evictIdleNow），短 TTL 便于断言；finally 里 dispose + 清目录。 */
async function withStores(fn, opts = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ppt-evict-'))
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

/* 把某键的最近访问拨到很久以前，模拟「空闲已超 TTL」（不必真等 5 分钟）。 */
const makeIdle = (stores, key) => stores._lastUsed.set(key, Date.now() - 10000)
const addSlide = (store) => { store.get().deck.slides.push({ id: 'slide-1', elements: [] }); store._save() }

test('常量默认值：空闲 5 分钟、巡检 60 秒', () => {
  assert.equal(IDLE_TTL_MS, 5 * 60 * 1000)
  assert.equal(EVICT_INTERVAL_MS, 60 * 1000)
})

test('空闲到期的实例被驱逐（真实计时）', async () => {
  await withStores(async (stores) => {
    stores.forSession(SID_A)
    assert.ok(stores.cache.has(SID_A))
    await sleep(60) // idleTtlMs=40
    const removed = await stores.evictIdleNow()
    assert.equal(removed, 1)
    assert.ok(!stores.cache.has(SID_A), '空闲实例应被移出缓存')
  }, { idleTtlMs: 40 })
})

test('最近用过的不驱逐；空闲的才驱逐', async () => {
  await withStores(async (stores) => {
    stores.forSession(SID_A)
    stores.forSession(SID_B)
    makeIdle(stores, SID_A) // A 空闲，B 刚用
    const removed = await stores.evictIdleNow()
    assert.equal(removed, 1)
    assert.ok(!stores.cache.has(SID_A))
    assert.ok(stores.cache.has(SID_B), '活跃会话不被驱逐')
  })
})

test('挂着长轮询 watcher 的不驱逐；退订后可驱逐', async () => {
  await withStores(async (stores) => {
    const store = stores.forSession(SID_A)
    const off = store.subscribe(() => {})
    assert.equal(store._waiters.size, 1)
    makeIdle(stores, SID_A)
    assert.equal(await stores.evictIdleNow(), 0, '有 watcher 时永不驱逐')
    assert.ok(stores.cache.has(SID_A))
    off()
    assert.equal(store._waiters.size, 0)
    assert.equal(await stores.evictIdleNow(), 1, '退订后空闲即可驱逐')
    assert.ok(!stores.cache.has(SID_A))
  })
})

test('持续被写（写队列不空）的不驱逐；停写后可驱逐', async () => {
  await withStores(async (stores) => {
    const store = stores.forSession(SID_A)
    let writing = true
    const writeLoop = () => store.enqueue(async () => {
      await sleep(2)
      store.get().title = '持续写'
      store._save()
      if (writing) writeLoop()
    })
    writeLoop()
    makeIdle(stores, SID_A)
    assert.equal(await stores.evictIdleNow(), 0, '写队列持续不空 → 放弃本轮驱逐')
    assert.ok(stores.cache.has(SID_A))
    writing = false
    await store._tail
    assert.equal(await stores.evictIdleNow(), 1, '停写后排空即可驱逐')
  })
})

test('驱逐前写已落盘；重建实例不丢未落盘（异步排队）写', async () => {
  await withStores(async (stores, dir) => {
    const store = stores.forSession(SID_A)
    const file = store.backend.file
    /* 异步排队一个写（不 await）：驱逐必须先排空它，落盘后才删。 */
    store.enqueue(() => { store.get().title = '排队中的稿子'; addSlide(store) })
    makeIdle(stores, SID_A)
    assert.equal(await stores.evictIdleNow(), 1)
    /* 落盘断言：文件里已有排队写的内容。 */
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.title, '排队中的稿子')
    assert.equal(onDisk.deck.slides.length, 1)
    /* 重建：新实例从盘上读回，不丢那份未落盘写。 */
    const rebuilt = stores.forSession(SID_A)
    assert.notEqual(rebuilt, store, '驱逐后重建的是新实例')
    assert.equal(rebuilt.get().title, '排队中的稿子')
    assert.equal(rebuilt.get().deck.slides.length, 1)
    assert.equal(path.join(dir, 'sessions', SID_A, 'deck.json'), file)
  })
})

test('驱逐后 sessions() 仍列得出（metadata-only，不静默消失）', async () => {
  await withStores(async (stores) => {
    stores.forSession(SID_A)
    stores.forSession(SID_B)
    stores.forSession(DEFAULT_SESSION) // default 不计入 sessions()
    makeIdle(stores, SID_A)
    makeIdle(stores, SID_B)
    makeIdle(stores, DEFAULT_SESSION)
    assert.equal(await stores.evictIdleNow(), 3)
    assert.deepEqual(stores.sessions().sort(), [SID_A, SID_B].sort(), '驱逐后列表仍在')
  })
})

test('reconcileInfo：活实例不刷 idle 钟；驱逐后仍对账得到且不复活', async () => {
  await withStores(async (stores) => {
    const store = stores.forSession(SID_A)
    addSlide(store)
    store.get().owner = { id: 'editor-1', ts: Date.now() / 1000, meta: { shadow: false } }
    store._save()
    /* 活实例：投影正确，且不刷新 idle 钟（随后仍可被驱逐——对账与驱逐解耦）。 */
    let info = stores.reconcileInfo(SID_A)
    assert.equal(info.hasContent, true)
    assert.equal(info.ownerLive, true)
    assert.equal(info.ownerShadow, false)
    makeIdle(stores, SID_A)
    stores.reconcileInfo(SID_A) // 对账不应让它「变活跃」
    assert.equal(await stores.evictIdleNow(), 1, '对账不刷 idle 钟，空闲仍可驱逐')
    /* 驱逐后：从元数据快照仍对账得到，且不复活实例。 */
    info = stores.reconcileInfo(SID_A)
    assert.ok(info, '被驱逐会话仍对账得到')
    assert.equal(info.hasContent, true)
    assert.equal(info.ownerLive, true)
    assert.ok(!stores.cache.has(SID_A), 'reconcileInfo 不复活实例')
    /* 未知会话 → null。 */
    assert.equal(stores.reconcileInfo('session-never-seen'), null)
  })
})

test('驱逐后影子 owner 旗标按时间自然 stale（不依赖活实例）', async () => {
  await withStores(async (stores) => {
    const store = stores.forSession(SID_A)
    addSlide(store)
    /* 一个早已过期的 owner（ts 很久以前）+ shadow 标记。 */
    store.get().owner = { id: 'editor-1', ts: Date.now() / 1000 - 3600, meta: { shadow: true } }
    store._save()
    makeIdle(stores, SID_A)
    await stores.evictIdleNow()
    const info = stores.reconcileInfo(SID_A)
    assert.equal(info.hasContent, true)
    assert.equal(info.ownerLive, false, '过期 owner 按时间现算为不存活')
    assert.equal(info.ownerShadow, true)
  })
})

test('单实例：驱逐排空期间被复用 → 返回同一实例且放弃本轮驱逐', async () => {
  await withStores(async (stores) => {
    const store = stores.forSession(SID_A)
    makeIdle(stores, SID_A)
    const pending = stores.evictIdleNow() // 启动驱逐（到排空 await 处让出）
    const reused = stores.forSession(SID_A) // 排空期间复用
    assert.equal(reused, store, '任何时刻同一 id 只有一个活实例')
    const removed = await pending
    assert.equal(removed, 0, '期间被复用 → 放弃本轮驱逐')
    assert.ok(stores.cache.has(SID_A))
  })
})

test('定时器驱动驱逐，dispose 可卸载', async () => {
  await withStores(async (stores) => {
    assert.ok(stores._evictTimer, 'autoEvict 时起了定时器')
    stores.forSession(SID_A)
    await sleep(80) // idleTtlMs=20 / evictIntervalMs=15 → 定时器应已驱逐
    assert.ok(!stores.cache.has(SID_A), '定时器周期驱逐生效')
    stores.dispose()
    assert.equal(stores._evictTimer, null)
    assert.equal(stores._disposed, true)
    assert.equal(await stores.evictIdleNow(), 0, '卸载后不再驱逐')
  }, { autoEvict: true, idleTtlMs: 20, evictIntervalMs: 15 })
})

test('autoEvict=false 不起定时器；evictIdleNow 仍可手动驱逐', async () => {
  await withStores(async (stores) => {
    assert.equal(stores._evictTimer, null)
    stores.forSession(SID_A)
    makeIdle(stores, SID_A)
    assert.equal(await stores.evictIdleNow(), 1)
  }, { autoEvict: false })
})