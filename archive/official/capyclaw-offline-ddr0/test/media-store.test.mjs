/**
 * resolveMediaStore 装配分支单测（套件化复用 ctx.assets，离线优先）。
 * 不触网：共享 store/工厂用桩，私有兜底用临时目录真仓做 put/get/has 往返。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveMediaStore, createMediaStore } from '../lib/media.mjs'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ddr0-media-'))
}
const noopLog = { info() {}, warn() {}, error() {} }

test('resolveMediaStore：共享 store 契约齐全 → 直接用共享池（同一引用）', () => {
  const shared = { put() {}, get() {}, has() {} }
  const got = resolveMediaStore({ assets: { store: shared }, dir: tmpDir(), log: noopLog })
  assert.equal(got, shared)
})

test('resolveMediaStore：共享 store 缺 has → 不当可用池，落工厂分支', () => {
  const dir = tmpDir()
  let factoryDir = null
  const factoryStore = { put() {}, get() {}, has() {} }
  const assets = {
    store: { put() {}, get() {} }, // 缺 has
    createFileStore({ dir: d }) { factoryDir = d; return factoryStore },
  }
  const got = resolveMediaStore({ assets, dir, log: noopLog })
  assert.equal(got, factoryStore)
  assert.equal(factoryDir, dir)
})

test('resolveMediaStore：core 默认 store=null → 用共享 createFileStore 工厂（私有目录）', () => {
  const dir = tmpDir()
  let factoryDir = null
  const factoryStore = { put() {}, get() {}, has() {} }
  const assets = { store: null, createFileStore({ dir: d }) { factoryDir = d; return factoryStore } }
  const got = resolveMediaStore({ assets, dir, log: noopLog })
  assert.equal(got, factoryStore)
  assert.equal(factoryDir, dir)
})

test('resolveMediaStore：无 asset-service（离线单装）→ 私有仓兜底，put/get/has 往返一致', async () => {
  const dir = tmpDir()
  const store = resolveMediaStore({ assets: null, dir, log: noopLog })
  const buf = Buffer.from('hello offline media')
  const asset = await store.put(buf, 'image/png')
  assert.match(asset.id, /^[a-f0-9]{64}$/)
  assert.equal(store.has(asset.id), true)
  const back = store.get(asset.id)
  assert.deepEqual(back.data, buf)
  assert.equal(back.contentType, 'image/png')
  // 与 createMediaStore 同实现（内容寻址 sha256 一致）
  const direct = createMediaStore({ dir })
  const again = await direct.put(buf, 'image/png')
  assert.equal(again.id, asset.id)
})
