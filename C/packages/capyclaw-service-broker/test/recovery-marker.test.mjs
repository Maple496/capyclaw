import test from 'node:test'
import assert from 'node:assert/strict'
import process from 'node:process'
import { spawnSync } from 'node:child_process'
import { darwinMarker, marker, queryWindowsIdentity } from '../lib/recovery.mjs'

/* 拿一个「确定已死」的 pid：起一个立刻退出的子进程，spawnSync 返回时它已被回收。
 * 跨平台可用，避免猜一个可能恰好活着的 pid。 */
function deadPid() {
  const r = spawnSync(process.execPath, ['-e', '0'], { stdio: 'ignore' })
  return r.pid
}

const LSTART = 'Wed Nov 19 10:00:00 2026'

test('darwinMarker：合法 lstart → darwin:<创建时间>', () => {
  const run = () => ({ status: 0, stdout: `${LSTART}\n` })
  assert.equal(darwinMarker(123, run), `darwin:${LSTART}`)
})

test('darwinMarker：单位数日期双空格（ps 的空格补齐）也认', () => {
  const run = () => ({ status: 0, stdout: 'Wed Nov  5 09:00:00 2026\n' })
  assert.equal(darwinMarker(123, run), 'darwin:Wed Nov  5 09:00:00 2026')
})

test('darwinMarker：非法输出重试 3 次后返回 null，绝不伪造身份', () => {
  let calls = 0
  const run = () => { calls += 1; return { status: 0, stdout: '不是日期' } }
  assert.equal(darwinMarker(123, run), null)
  assert.equal(calls, 3)
})

test('darwinMarker：查询抛错/非零退出都返回 null', () => {
  assert.equal(darwinMarker(123, () => { throw new Error('boom') }), null)
  assert.equal(darwinMarker(123, () => ({ status: 1, stdout: '' })), null)
})

test('darwinMarker：非法 pid 直接 null，不发起查询', () => {
  let calls = 0
  const run = () => { calls += 1; return { status: 0, stdout: LSTART } }
  for (const pid of [0, -1, 1.5, NaN, '123']) {
    assert.equal(darwinMarker(pid, run), null)
  }
  assert.equal(calls, 0)
})

test('queryWindowsIdentity：首次合法即返回，只查一次', () => {
  let calls = 0
  const run = () => { calls += 1; return { status: 0, stdout: '638000000000000000' } }
  const value = queryWindowsIdentity('script', (v) => /^\d+$/.test(v), run)
  assert.equal(value, '638000000000000000')
  assert.equal(calls, 1)
})

test('marker：非法 pid 在任何平台都返回 null', () => {
  assert.equal(marker(0), null)
  assert.equal(marker(-5), null)
})

test('marker：darwin 分支对已死 pid 返回 null（ps 缺失或查无此进程都成立）', () => {
  const orig = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
  try {
    assert.equal(marker(deadPid()), null)
  } finally {
    Object.defineProperty(process, 'platform', orig)
  }
})
