/**
 * os.exec 进程执行端口的契约测试。
 *
 * 端口存在的理由：应用不再 import node:child_process，一次性子进程行为（超时、输出上限、
 * 退出码与错误）由内核统一，套件之间不会各写一份超时/杀进程逻辑。
 * 所以测试盯的是「端口承诺」：退出码、stdout/stderr、超时、缺可执行文件、输入、输出截断。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createExec } from '../lib/subsystems/exec.mjs'

const NODE = process.execPath

/** 直接执行内联脚本：node -e <source>（跨平台，不依赖 shell 命令）。 */
function runScript(exec, source, options = {}) {
  return exec.execFile(NODE, ['-e', source], options)
}

test('creates spawn/execFile and rejects empty file', () => {
  const exec = createExec()
  assert.equal(typeof exec.spawn, 'function')
  assert.equal(typeof exec.execFile, 'function')
  assert.throws(() => exec.spawn('', []), TypeError)
  assert.throws(() => exec.execFile('   '), TypeError)
  assert.throws(() => exec.execFile(NODE, 'not-an-array'), TypeError)
})

test('execFile 收集退出码、stdout、stderr', async () => {
  const exec = createExec()
  const done = await runScript(exec, 'process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 3')
  assert.equal(done.code, 3)
  assert.equal(done.signal, null)
  assert.equal(done.timedOut, false)
  assert.equal(done.truncated, false)
  assert.equal(done.stdout.toString(), 'out')
  assert.equal(done.stderr.toString(), 'err')
})

test('execFile 超时会杀掉进程并标记 timedOut', async () => {
  const exec = createExec()
  const startedAt = Date.now()
  const done = await runScript(exec, 'setTimeout(() => {}, 30000)', { timeoutMs: 200 })
  const elapsed = Date.now() - startedAt
  assert.equal(done.timedOut, true)
  assert.ok(elapsed < 5000, `超时应在 5s 内返回，实际 ${elapsed}ms`)
  assert.equal(done.stdout.toString(), '')
})

test('execFile 缺可执行文件时 reject 原始错误（ENOENT）', async () => {
  const exec = createExec()
  await assert.rejects(
    () => exec.execFile(NODE + '-definitely-missing', []),
    (error) => error && error.code === 'ENOENT',
  )
})

test('execFile 支持 input 写入 stdin', async () => {
  const exec = createExec()
  const done = await runScript(
    exec,
    'let buf=""; process.stdin.on("data", (c) => buf += c); process.stdin.on("end", () => { process.stdout.write(buf.toUpperCase()); process.stdin.pause() })',
    { input: 'hello' },
  )
  assert.equal(done.code, 0)
  assert.equal(done.stdout.toString(), 'HELLO')
})

test('execFile 超过 maxBuffer 时截断并杀进程', async () => {
  const exec = createExec()
  const done = await runScript(exec, 'const b = Buffer.alloc(2 * 1024 * 1024); process.stdout.write(b)', {
    maxBuffer: 64 * 1024,
    timeoutMs: 10000,
  })
  assert.equal(done.truncated, true)
  assert.ok(done.stdout.length <= 64 * 1024)
})

test('spawn 返回子进程句柄（流式场景可自行消费）', async () => {
  const exec = createExec()
  const child = exec.spawn(NODE, ['-e', 'process.stdout.write("streamed")'], { stdio: ['ignore', 'pipe', 'ignore'] })
  let text = ''
  child.stdout.on('data', (chunk) => { text += chunk.toString() })
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  assert.equal(code, 0)
  assert.equal(text, 'streamed')
})
