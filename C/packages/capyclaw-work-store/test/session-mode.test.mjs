/**
 * 会话模式锁（F）：一个会话只有一次认领工作台种类的机会，认领后终生固化。
 * 钉住 work-store 的 claimSessionMode/getSessionMode 语义：首认领、同种类放行、
 * 异种类硬拒、无会话身份跳过、跨会话互不影响、tx 原子（并发只一个成功）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createWorkStore } from '../src/index.mjs'

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-store-mode-'))
  const store = createWorkStore({ dir })
  return { store, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

test('首认领固化：fresh=true，getSessionMode 读回 kind/claimedBy', () => {
  const { store, cleanup } = tmpStore()
  assert.equal(store.getSessionMode('s1'), null, '未认领为 null')
  const r = store.claimSessionMode('s1', 'ppt', 'wb_1')
  assert.equal(r.ok, true)
  assert.equal(r.fresh, true)
  assert.equal(r.kind, 'ppt')
  const mode = store.getSessionMode('s1')
  assert.equal(mode.kind, 'ppt')
  assert.equal(mode.claimedBy, 'wb_1')
  assert.equal(typeof mode.claimedAt, 'number')
  cleanup()
})

test('同种类再认领放行（fresh=false），异种类硬拒且不改既有记录', () => {
  const { store, cleanup } = tmpStore()
  store.claimSessionMode('s1', 'ppt')
  const same = store.claimSessionMode('s1', 'ppt', 'wb_2')
  assert.equal(same.ok, true)
  assert.equal(same.fresh, false)
  const other = store.claimSessionMode('s1', 'canvas', 'wb_3')
  assert.equal(other.ok, false)
  assert.equal(other.lockedTo, 'ppt', '指明已固化种类')
  assert.equal(other.kind, 'canvas')
  assert.equal(store.getSessionMode('s1').kind, 'ppt', '硬拒不改既有记录')
  cleanup()
})

test('无会话身份跳过（standalone default 不启用）', () => {
  const { store, cleanup } = tmpStore()
  const r = store.claimSessionMode('', 'ppt')
  assert.equal(r.ok, true)
  assert.equal(r.skipped, true)
  assert.equal(store.getSessionMode(''), null)
  cleanup()
})

test('跨会话互不影响：s1=ppt 不妨碍 s2=canvas', () => {
  const { store, cleanup } = tmpStore()
  assert.equal(store.claimSessionMode('s1', 'ppt').ok, true)
  assert.equal(store.claimSessionMode('s2', 'canvas').ok, true)
  assert.equal(store.getSessionMode('s1').kind, 'ppt')
  assert.equal(store.getSessionMode('s2').kind, 'canvas')
  cleanup()
})

test('kind 缺失抛错（不允许认领空种类）', () => {
  const { store, cleanup } = tmpStore()
  assert.throws(() => store.claimSessionMode('s1', ''), /需要 kind/)
  cleanup()
})

test('显式认领（展示墙点选）：explicit=true 落盘并被 getSessionMode 读回', () => {
  const { store, cleanup } = tmpStore()
  const r = store.claimSessionMode('s1', 'ppt', 'wall-workbench', { explicit: true })
  assert.equal(r.ok, true)
  assert.equal(r.fresh, true)
  assert.equal(r.explicit, true)
  const mode = store.getSessionMode('s1')
  assert.equal(mode.kind, 'ppt')
  assert.equal(mode.explicit, true, '显式标记持久化')
  assert.equal(mode.claimedBy, 'wall-workbench')
  cleanup()
})

test('懒认领不带 explicit：默认记录无显式标记（内容闸照常生效）', () => {
  const { store, cleanup } = tmpStore()
  const r = store.claimSessionMode('s1', 'ppt', 'wb_lazy')
  assert.equal(r.ok, true)
  assert.equal(r.explicit, false)
  assert.notEqual(store.getSessionMode('s1').explicit, true)
  cleanup()
})

test('同种类显式再认领只升不降：懒认领可被显式选择升级，claimedAt/claimedBy 留痕不变', () => {
  const { store, cleanup } = tmpStore()
  store.claimSessionMode('s1', 'ppt', 'wb_lazy')
  const before = store.getSessionMode('s1')
  const up = store.claimSessionMode('s1', 'ppt', 'wall-workbench', { explicit: true })
  assert.equal(up.ok, true)
  assert.equal(up.fresh, false)
  assert.equal(up.explicit, true)
  const after = store.getSessionMode('s1')
  assert.equal(after.explicit, true, '升级为显式')
  assert.equal(after.claimedAt, before.claimedAt, '首次认领时间不变')
  assert.equal(after.claimedBy, 'wb_lazy', '首次认领者留痕不变')
  /* 已是显式后，普通再认领不降级。 */
  const plain = store.claimSessionMode('s1', 'ppt', 'wb_other')
  assert.equal(plain.explicit, true, 'explicit 只升不降')
  assert.equal(store.getSessionMode('s1').explicit, true)
  cleanup()
})

test('显式认领仍受终生固化约束：异种类硬拒，explicit 不改既有记录', () => {
  const { store, cleanup } = tmpStore()
  store.claimSessionMode('s1', 'ppt', 'wall-workbench', { explicit: true })
  const other = store.claimSessionMode('s1', 'canvas', 'wall-workbench', { explicit: true })
  assert.equal(other.ok, false)
  assert.equal(other.lockedTo, 'ppt')
  assert.equal(store.getSessionMode('s1').kind, 'ppt')
  assert.equal(store.getSessionMode('s1').explicit, true)
  cleanup()
})

test('认领在事务内原子：tx 中读-改-写一致，回滚不留痕', () => {
  const { store, cleanup } = tmpStore()
  /* 事务内认领成功。 */
  const r = store.tx((api) => api.claimSessionMode('s1', 'ppt', 'wb_tx'))
  assert.equal(r.ok, true)
  assert.equal(store.getSessionMode('s1').kind, 'ppt')
  /* 事务抛错回滚：认领不落盘。 */
  assert.throws(() => store.tx((api) => {
    api.claimSessionMode('s2', 'canvas')
    throw new Error('boom')
  }), /boom/)
  assert.equal(store.getSessionMode('s2'), null, '回滚后未认领')
  cleanup()
})