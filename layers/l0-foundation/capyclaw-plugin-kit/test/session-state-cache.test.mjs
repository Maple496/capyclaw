import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { openSessionState } from '../src/store/session-state.mjs'

test('claimSessionMode：同种类重复认领不再写盘（热路径去写）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-state-claim-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const state = openSessionState({ file: path.join(dir, 'state.json') })
  const first = state.claimSessionMode('s1', 'ppt', 'test')
  assert.equal(first.ok, true)
  assert.equal(first.fresh, true)
  const before = fs.readFileSync(state.file, 'utf8')
  await new Promise((r) => setTimeout(r, 15))
  const second = state.claimSessionMode('s1', 'ppt', 'test')
  assert.equal(second.ok, true)
  assert.equal(second.fresh, false)
  assert.equal(fs.readFileSync(state.file, 'utf8'), before, '重复认领同一模式不应改写状态文件')
  /* 异种类仍硬拒，且不覆盖。 */
  const denied = state.claimSessionMode('s1', 'browser', 'test')
  assert.equal(denied.ok, false)
  assert.equal(denied.lockedTo, 'ppt')
  assert.equal(fs.readFileSync(state.file, 'utf8'), before)
})

test('claimSessionMode：其它进程写入后本实例能读到新锁（文件戳失效缓存）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-state-mtime-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'state.json')
  const a = openSessionState({ file })
  const b = openSessionState({ file })
  assert.equal(a.getSessionMode('s2'), null)
  const out = b.claimSessionMode('s2', 'canvas', 'other')
  assert.equal(out.ok, true)
  assert.equal(a.getSessionMode('s2')?.kind, 'canvas', '另一实例写盘后应看到新状态')
})
