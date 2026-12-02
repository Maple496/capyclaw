/**
 * impl.mjs 异步 npm 子进程回归（审计修复：spawnSync → spawn + Promise 包装）。
 *
 * 钉死三件事：
 *   1. npm 运行期间事件循环不被阻塞（setInterval 心跳在 spawn 期间持续触发）；
 *   2. stdout/stderr/退出码传递正确（结果与 spawnSync 同形：status/stdout/stderr/error）；
 *   3. 错误路径（spawn 同步抛错 / child 'error' 事件 / 超时 kill）返回 status:null + error，
 *      不 reject——调用方按 status !== 0 判失败，错误文案与原来一致。
 *
 * 只用本地 npm 命令（--version / run 缺脚本 / pack），不联网、不碰 registry。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { rawNpmRun, packGateErrors, orderGate } from '../../../official/capyclaw-publisher/server/impl.mjs'

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-async-test-'))
  try {
    return await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('rawNpmRun：npm --version 成功——status 0、stdout 是版本号、stderr 是字符串', async () => {
  const r = await rawNpmRun(['--version'])
  assert.equal(r.status, 0)
  assert.match(String(r.stdout).trim(), /^\d+\.\d+\.\d+/)
  assert.equal(typeof r.stderr, 'string')
  assert.equal(r.error, undefined)
})

test('rawNpmRun：异步 npm 调用期间事件循环不被阻塞（心跳持续触发）', async () => {
  let ticks = 0
  const timer = setInterval(() => { ticks += 1 }, 10)
  try {
    const r = await rawNpmRun(['--version'])
    assert.equal(r.status, 0)
    /* npm 启动至少几百毫秒：若事件循环被 spawnSync 钉死，ticks 会是 0。 */
    assert.ok(ticks >= 3, `npm 运行期间心跳应持续触发（实际 ${ticks} 次）`)
  } finally {
    clearInterval(timer)
  }
})

test('rawNpmRun：非零退出码与 stderr 原样传回', () => withTempDir(async (dir) => {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'impl-async-fixture', version: '0.1.0' }))
  const r = await rawNpmRun(['run', 'no-such-script-xyz'], { cwd: dir })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /missing script/i)
}))

test('rawNpmRun：child error 事件（cwd 不存在）→ status null + error，不 reject', async () => {
  const cwd = path.join(os.tmpdir(), 'impl-async-missing-dir-xyz')
  const r = await rawNpmRun(['--version'], { cwd })
  assert.equal(r.status, null)
  assert.ok(r.error instanceof Error)
  assert.match(r.error.message, /ENOENT/)
  assert.equal(typeof r.stdout, 'string')
  assert.equal(typeof r.stderr, 'string')
})

test('rawNpmRun：spawn 同步抛错（cwd 含 NUL）→ status null + error，不 reject', async () => {
  const cwd = `${path.join(os.tmpdir(), 'impl-async-bad')}${String.fromCharCode(0)}dir`
  const r = await rawNpmRun(['--version'], { cwd })
  assert.equal(r.status, null)
  assert.ok(r.error instanceof Error)
  assert.match(r.error.message, /null bytes|cwd/i)
})

test('rawNpmRun：timeout 到点杀子进程 → ETIMEDOUT（与 spawnSync 超时同形）', async () => {
  const r = await rawNpmRun(['--version'], { timeout: 1 })
  assert.equal(r.status, null)
  assert.equal(r.error?.code, 'ETIMEDOUT')
})

test('packGateErrors：真 npm pack + tar 解包全异步——心跳不阻塞、干净包零错误', () => withTempDir(async (dir) => {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'impl-async-fixture', version: '0.1.0' }))
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const x = 1\n')
  let ticks = 0
  const timer = setInterval(() => { ticks += 1 }, 10)
  let errors
  try {
    errors = await packGateErrors({ name: 'impl-async-fixture', version: '0.1.0' }, dir, { rawNpmRun })
  } finally {
    clearInterval(timer)
  }
  assert.deepEqual(errors, [])
  assert.ok(ticks >= 3, `pack + tar 期间心跳应持续触发（实际 ${ticks} 次）`)
}))

test('packGateErrors：dry-run 失败文案不变（stderr 前 200 字符）', async () => {
  const npm = { rawNpmRun: async () => ({ status: 1, stdout: '', stderr: 'boom' }) }
  const errors = await packGateErrors({ name: '@capyclaw/x', version: '0.1.0' }, os.tmpdir(), npm)
  assert.deepEqual(errors, ['npm pack --dry-run 失败: boom'])
})

test('orderGate：异步 npmView（返回 Promise）同样可判定', async () => {
  const pkg = { name: '@capyclaw/a', dependencies: { '@capyclaw/dep': '^1.0.0' } }
  const npmView = async () => ({ status: 1 })
  const { errors, warnings } = await orderGate(pkg, new Map(), new Set(['@capyclaw/dep']), { npmView })
  assert.deepEqual(errors, [])
  assert.equal(warnings.length, 1)
})
