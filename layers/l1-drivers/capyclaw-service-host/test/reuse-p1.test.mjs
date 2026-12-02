/**
 * service-host P1 回归：
 *   复用身份加 workdir（同版本不同数据目录不得静默复用错实例）
 *   close 后可再 listen（第二次 close 不再空操作泄漏锁）
 *   探针「不可结论」（超时）保守拒绝抢锁，不得顶成双开 split-brain
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createServiceApp } from '../src/index.mjs'
import { setTuning, resetTuning } from '../src/tuning.mjs'

const mkHostDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'service-host-p1-'))
function makeApp({ version = '0.2.0', contractVersion = '1.0.0', id = 'demo-service' } = {}) {
  return createServiceApp({ id, title: 'Demo', version, contractVersion, health: () => ({ bridge: 'demo' }) })
}

test('healthz 暴露 workdir；同版本同契约但数据目录不同 → 拒绝复用', async () => {
  const dirA = mkHostDir()
  const dirB = mkHostDir()
  const first = makeApp()
  const started = await first.listen({ port: 0, hostDir: dirA, lockFile: path.join(dirA, 's.lock'), strictPort: true })
  try {
    const health = await first.health()
    assert.equal(health.workdir, path.resolve(dirA), 'healthz 必须暴露数据目录供复用身份比对')
    const second = makeApp()
    await assert.rejects(
      () => second.listen({ port: started.port, hostDir: dirB, lockFile: path.join(dirB, 's2.lock'), strictPort: true }),
      (error) => { assert.match(error.message, /拒绝复用|错数据目录/); return true },
    )
  } finally {
    await first.close()
    fs.rmSync(dirA, { recursive: true, force: true })
    fs.rmSync(dirB, { recursive: true, force: true })
  }
})

test('同版本同契约同数据目录 → 仍复用（workdir 闸不误伤）', async () => {
  const dir = mkHostDir()
  const first = makeApp()
  const started = await first.listen({ port: 0, hostDir: dir, lockFile: path.join(dir, 's.lock'), strictPort: true })
  try {
    const second = makeApp()
    const reused = await second.listen({ port: started.port, hostDir: dir, lockFile: path.join(dir, 's.lock'), strictPort: true })
    assert.equal(reused.reused, true)
  } finally {
    await first.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('close 后可再 listen，且第二次 close 真的释放锁（不再空操作泄漏）', async () => {
  const dir = mkHostDir()
  const lockFile = path.join(dir, 's.lock')
  const app = makeApp()
  try {
    const first = await app.listen({ port: 0, hostDir: dir, lockFile, strictPort: true })
    assert.ok(first.port > 0)
    await app.close()
    assert.equal(fs.existsSync(lockFile), false, '第一次 close 应释放锁')
    /* 再 listen：旧代码 closed 永不复位，第二次 close 变空操作。 */
    const second = await app.listen({ port: 0, hostDir: dir, lockFile, strictPort: true })
    assert.ok(second.port > 0, 'close 之后必须能再次 listen')
    await app.close()
    assert.equal(fs.existsSync(lockFile), false, '第二次 close 也必须真的释放锁')
  } finally {
    await app.close().catch(() => {})
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('探针超时（不可结论）→ 保守拒绝抢锁，不得顶成双开', async () => {
  const dir = mkHostDir()
  const lockFile = path.join(dir, 's.lock')
  const first = makeApp()
  /* 让持有锁的实例健康端点应答慢于探针超时 → 探针「不可结论」。 */
  first.setHealth(async () => { await new Promise((r) => setTimeout(r, 300)); return { bridge: 'demo' } })
  const started = await first.listen({ port: 0, hostDir: dir, lockFile, strictPort: true })
  setTuning({ reuseProbeTimeoutMs: 50 })
  try {
    const second = makeApp()
    await assert.rejects(
      () => second.listen({ port: 0, hostDir: dir, lockFile, strictPort: true }),
      (error) => { assert.match(error.message, /已有另一个实例在运行/); return true },
    )
    /* 锁必须仍是持有者的，未被误当残留清除。 */
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
    assert.equal(lock.port, started.port, '不可结论时不得回收活锁')
  } finally {
    resetTuning()
    await first.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})