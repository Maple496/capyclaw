/**
 * 策略层语义测试：每个可进化基因都必须有**可观察**的行为差异，
 * 否则进化搜索会在同分个体间空转（基因组改变但行为不变 ⇒ 评估噪声）。
 *
 * 这里同时钉住「默认值 = 生产行为」这条不变量：
 * resolveStrategy() 不给 patch 时，必须逐项等于 2026-11-25 优化后的行为
 * （stat-cache 校验 / 无 meta 缓存 / 去重跳过重写 / tmp+rename / 不 fsync /
 *  1MB 拐点的混合投递 / 4096 条校验缓存）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createFileAssetStore, createAssetRoutes } from '../src/index.mjs'
import {
  STRATEGY_SPACE,
  STRATEGY_DEFAULTS,
  resolveStrategy,
  setStrategy,
  resetStrategy,
  strategySignature,
  strategyDiff,
} from '../src/strategy.mjs'

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-strategy-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略 */ } })
  return dir
}

const PAYLOAD = Buffer.from('x'.repeat(4096))

test.afterEach(() => resetStrategy())

test('默认值 = 生产行为（逐项）', () => {
  resetStrategy()
  const S = resolveStrategy()
  assert.equal(S.verify, 'stat-cache')
  assert.equal(S.metaCache, 'off')
  assert.equal(S.dedupeMeta, 'skip')
  assert.equal(S.writeMode, 'atomic')
  assert.equal(S.fsync, 'none')
  assert.equal(S.delivery, 'hybrid')
  assert.equal(S.deliveryBufferMaxBytes, 1024 * 1024)
  assert.equal(S.verifiedCacheMax, 4096)
  assert.deepEqual(S, { ...STRATEGY_DEFAULTS })
})

test('策略空间是单一真源：每个键都有 kind/default，enum 默认值在 values 内', () => {
  for (const [key, spec] of Object.entries(STRATEGY_SPACE)) {
    assert.ok(spec.kind === 'enum' || spec.kind === 'int', `${key} kind`)
    if (spec.kind === 'enum') assert.ok(spec.values.includes(spec.default), `${key} 默认值必须在 values 内`)
    else {
      assert.ok(spec.default >= spec.min && spec.default <= spec.max, `${key} 默认值必须在范围内`)
    }
  }
})

test('非法值回落到默认值，数值被夹紧（不静默接受垃圾基因组）', () => {
  const S = resolveStrategy({ verify: 'nope', deliveryBufferMaxBytes: 9e9, verifiedCacheMax: -5 })
  assert.equal(S.verify, 'stat-cache')
  assert.equal(S.deliveryBufferMaxBytes, 64 * 1024 * 1024)
  assert.equal(S.verifiedCacheMax, 0)
})

test('env 覆盖：分组与扁平两种形状都认（子进程验证，避免模块级缓存干扰）', async () => {
  const { execFileSync } = await import('node:child_process')
  const script = `
    import { resolveStrategy } from './src/strategy.mjs'
    process.stdout.write(JSON.stringify(resolveStrategy()))
  `
  const group = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, DSH_ASSET_STRATEGY_JSON: JSON.stringify({ 'dsh-asset-service': { verify: 'hash-always' } }) },
    encoding: 'utf8',
  })
  assert.equal(JSON.parse(group).verify, 'hash-always')
  const flat = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, DSH_ASSET_STRATEGY_JSON: JSON.stringify({ delivery: 'stream' }) },
    encoding: 'utf8',
  })
  assert.equal(JSON.parse(flat).delivery, 'stream')
})

test('verify=stat-cache：同尺寸篡改（mtime 变）被全量校验挡住', (t) => {
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir })
  return store.put(PAYLOAD).then(({ id }) => {
    assert.ok(store.get(id))
    /* 同尺寸覆盖：size 不变、mtime 变 ⇒ 缓存失效 ⇒ 全量 sha256 ⇒ 拒绝 */
    fs.writeFileSync(path.join(dir, id), Buffer.from('y'.repeat(4096)))
    assert.equal(store.get(id), null)
  })
})

test('verify=hash-always：每次都复核，同尺寸篡改必被拒', async (t) => {
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir, strategy: { verify: 'hash-always' } })
  const { id } = await store.put(PAYLOAD)
  assert.ok(store.get(id))
  const file = path.join(dir, id)
  const st = fs.statSync(file)
  fs.writeFileSync(file, Buffer.from('z'.repeat(4096)))
  fs.utimesSync(file, st.atime, st.mtime) /* 连 mtime 都伪造回去 */
  assert.equal(store.get(id), null)
})

test('verify=trust：放弃完整性复核（最快的方案，也是被约束淘汰的那类）', async (t) => {
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir, strategy: { verify: 'trust' } })
  const { id } = await store.put(PAYLOAD)
  const file = path.join(dir, id)
  fs.writeFileSync(file, Buffer.from('q'.repeat(4096)))
  const got = store.get(id)
  assert.ok(got, 'trust 策略下不校验，仍返回数据')
  assert.equal(got.data.toString(), 'q'.repeat(4096))
})

test('verifiedCacheMax=0：缓存关闭后同尺寸篡改照样被拒（等价 hash-always 成本）', async (t) => {
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir, strategy: { verifiedCacheMax: 0 } })
  const { id } = await store.put(PAYLOAD)
  assert.ok(store.get(id))
  const file = path.join(dir, id)
  const st = fs.statSync(file)
  fs.writeFileSync(file, Buffer.from('w'.repeat(4096)))
  fs.utimesSync(file, st.atime, st.mtime)
  assert.equal(store.get(id), null)
})

test('metaCache=mtime：meta 改写后 content-type 立刻可见（mtime 失效）', async (t) => {
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir, strategy: { metaCache: 'mtime' } })
  const { id } = await store.put(PAYLOAD, 'text/plain')
  assert.equal(store.get(id).contentType, 'text/plain')
  assert.equal(store.get(id).contentType, 'text/plain') /* 命中缓存路径 */
  const metaFile = path.join(dir, `${id}.meta.json`)
  /* mtime 缓存有固有粒度：同一时钟 tick 内的改写可能 mtime 不变。生产里对象不可变，
   * 不影响正确性；测试必须跨过 tick 才能验证「mtime 变 ⇒ 重读」这条失效路径。 */
  await new Promise((resolve) => setTimeout(resolve, 30))
  fs.writeFileSync(metaFile, JSON.stringify({ contentType: 'image/png', size: PAYLOAD.length }))
  assert.equal(store.get(id).contentType, 'image/png')
})

test('metaCache=mtime：delete 后缓存同步失效，不会吐旧 content-type', async (t) => {
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir, strategy: { metaCache: 'mtime' } })
  const { id } = await store.put(PAYLOAD, 'text/plain')
  assert.equal(store.get(id).contentType, 'text/plain')
  await store.delete(id)
  assert.equal(store.get(id), null)
  const again = await store.put(PAYLOAD, 'image/png')
  assert.equal(again.id, id)
  assert.equal(store.get(id).contentType, 'image/png')
})

test('writeMode=direct：同样可读写，且不留 .tmp 残留', async (t) => {
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir, strategy: { writeMode: 'direct' } })
  const { id } = await store.put(PAYLOAD)
  assert.equal(store.get(id).data.length, PAYLOAD.length)
  const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.tmp-'))
  assert.deepEqual(leftovers, [])
})

test('fsync=data：写后落盘，数据可读且内容一致', async (t) => {
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir, strategy: { fsync: 'data' } })
  const { id } = await store.put(PAYLOAD, 'application/octet-stream')
  const got = store.get(id)
  assert.equal(got.data.length, PAYLOAD.length)
  assert.equal(got.contentType, 'application/octet-stream')
})

test('delivery：buffer 一律整块、stream 一律流式、hybrid 按阈值切换', async (t) => {
  const big = Buffer.alloc(2 * 1024 * 1024, 7)
  const cases = [
    { strategy: { delivery: 'buffer' }, expectData: true },
    { strategy: { delivery: 'stream' }, expectData: false },
    { strategy: { delivery: 'hybrid', deliveryBufferMaxBytes: 4096 }, expectData: false },
    { strategy: { delivery: 'hybrid', deliveryBufferMaxBytes: 8 * 1024 * 1024 }, expectData: true },
  ]
  for (const { strategy, expectData } of cases) {
    const dir = tmpDir(t)
    const store = createFileAssetStore({ dir, strategy })
    const { id } = await store.put(big)
    store.get(id) /* 先全量校验一次，让 open() 旁路可用 */
    const opened = store.open(id)
    assert.ok(opened, `${JSON.stringify(strategy)} open 应可用`)
    assert.equal(Boolean(opened.data), expectData, `${JSON.stringify(strategy)} 投递形状`)
    if (opened.stream) {
      let total = 0
      for await (const chunk of opened.stream) total += chunk.length
      assert.equal(total, big.length)
    }
  }
})

test('dedupeMeta=rewrite：重复 put 无条件重写 meta（mtime 前进）；skip 不写', async (t) => {
  for (const [mode, expectChanged] of [['rewrite', true], ['skip', false]]) {
    const dir = tmpDir(t)
    const store = createFileAssetStore({ dir, strategy: { dedupeMeta: mode } })
    const { id } = await store.put(PAYLOAD, 'text/plain')
    const metaFile = path.join(dir, `${id}.meta.json`)
    const before = fs.statSync(metaFile).mtimeMs
    await new Promise((resolve) => setTimeout(resolve, 25))
    await store.put(PAYLOAD, 'text/plain')
    const after = fs.statSync(metaFile).mtimeMs
    assert.equal(after !== before, expectChanged, `dedupeMeta=${mode}`)
  }
})

test('signature 稳定且与键序无关；diff 只列真正偏离默认的基因', () => {
  const a = resolveStrategy({ verify: 'hash-always', delivery: 'stream' })
  const b = resolveStrategy({ delivery: 'stream', verify: 'hash-always' })
  assert.equal(strategySignature(a), strategySignature(b))
  assert.notEqual(strategySignature(a), strategySignature(resolveStrategy()))
  const diff = strategyDiff({ verify: 'hash-always', delivery: 'stream' })
  assert.deepEqual(Object.keys(diff).sort(), ['delivery', 'verify'])
  assert.deepEqual(strategyDiff(), {})
})

test('setStrategy 注入后 createFileAssetStore 生效（不传 strategy 也读到进程策略）', async (t) => {
  setStrategy({ delivery: 'stream' })
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir })
  const { id } = await store.put(Buffer.alloc(1024, 3))
  store.get(id)
  const opened = store.open(id)
  assert.ok(opened.stream, '进程策略 delivery=stream 应生效')
  /* 必须消费/销毁流：否则测试结束删临时目录后流才去 open，会变成异步悬空错误。 */
  for await (const _chunk of opened.stream) { /* drain */ }
})

test('显式 strategy 优先于 setStrategy（评估器隔离注入不被进程默认污染）', async (t) => {
  setStrategy({ verify: 'trust' })
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir, strategy: { verify: 'hash-always' } })
  const { id } = await store.put(PAYLOAD)
  const file = path.join(dir, id)
  fs.writeFileSync(file, Buffer.from('r'.repeat(4096)))
  assert.equal(store.get(id), null, '显式 hash-always 必须复核并拒绝')
})

test('HTTP 路由在 hash-always 下仍能正确响应 GET/HEAD（回落整块路径）', async (t) => {
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir, strategy: { verify: 'hash-always' } })
  const routes = createAssetRoutes({ assetStore: store })
  const { id } = await store.put(PAYLOAD, 'text/plain')
  const res = {
    statusCode: null,
    headers: null,
    chunks: [],
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; return this },
    end(chunk) { if (chunk !== undefined) this.chunks.push(Buffer.from(chunk)); this.ended = true },
    on() {}, destroy() {},
  }
  const req = { method: 'GET', headers: {} }
  const handled = await routes(req, res, new URL(`http://x/assets/${id}`))
  assert.equal(handled, true)
  assert.equal(res.statusCode, 200)
  assert.equal(Buffer.concat(res.chunks).length, PAYLOAD.length)
  assert.equal(res.headers['content-type'], 'text/plain')
  assert.equal(res.headers['content-length'], PAYLOAD.length)
})