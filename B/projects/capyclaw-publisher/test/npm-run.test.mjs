/**
 * npmRun 错误路径回归（审计修复 4）。
 *
 * 旧代码在 spawn 同步抛错的 catch 里先 finish(-1) 再赋 stderr——Promise 已经带着
 * 空 stderr resolve 了，错误信息整个丢掉；而且 messageOf 当时在 drop.mjs 里根本
 * 没有定义，错误路径实际会抛 ReferenceError（child 'error' 事件里更是未捕获异常）。
 *
 * 两个用例都不会真的跑 npm：spawn 在进程创建之前就失败。不联网、不碰 registry。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

import { npmRun } from '../../../official/capyclaw-publisher/server/drop.mjs'

test('npmRun：spawn 同步抛错（cwd 含 NUL）→ status -1 且 stderr 保住错误信息', async () => {
  const cwd = `${path.join(os.tmpdir(), 'publisher-bad')}${String.fromCharCode(0)}dir`
  const result = await npmRun(['--version'], { cwd, timeout: 5000 })
  assert.equal(result.status, -1)
  assert.ok(result.stderr.length > 0, 'stderr 不能为空（旧代码在这里丢信息）')
  assert.match(result.stderr, /null bytes|cwd/)
})

test('npmRun：child error 事件（cwd 不存在）→ status -1 且 stderr 保住 ENOENT', async () => {
  const cwd = path.join(os.tmpdir(), 'publisher-npm-run-missing-dir-xyz')
  const result = await npmRun(['--version'], { cwd, timeout: 5000 })
  assert.equal(result.status, -1)
  assert.ok(result.stderr.length > 0, 'stderr 不能为空')
  assert.match(result.stderr, /ENOENT/)
})