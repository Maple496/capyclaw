/**
 * 端口复用身份闸：同身份才复用，旧进程绝不冒充新代码。
 *
 * 回归 2026-11-07：套件 0.3.1 启动时复用了 9 小时前的 0.2.0 relay
 * （contractVersion 同为 1.0.0），新代码从未运行，编辑器页面停在旧实现。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { createServiceApp } from '../src/index.mjs'

const mkHostDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'service-host-reuse-'))

function makeApp(hostDir, { version, contractVersion = '1.0.0', id = 'demo-service' } = {}) {
  return createServiceApp({
    id,
    title: 'Demo',
    version,
    contractVersion,
    health: () => ({ bridge: 'demo' }),
  })
}

test('同版本同契约：复用已有实例', async () => {
  const dir = mkHostDir()
  const first = makeApp(dir, { version: '0.2.0' })
  const started = await first.listen({ port: 0, hostDir: dir, lockFile: path.join(dir, 's.lock'), strictPort: true })
  try {
    const second = makeApp(dir, { version: '0.2.0' })
    const reused = await second.listen({ port: started.port, hostDir: dir, lockFile: path.join(dir, 's.lock'), strictPort: true })
    assert.equal(reused.reused, true)
    assert.equal(reused.port, started.port)
  } finally {
    await first.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('版本不同：拒绝复用并给出可执行的错误', async () => {
  const dir = mkHostDir()
  const first = makeApp(dir, { version: '0.2.0' })
  const started = await first.listen({ port: 0, hostDir: dir, lockFile: path.join(dir, 's.lock'), strictPort: true })
  try {
    const second = makeApp(dir, { version: '0.3.1' })
    await assert.rejects(
      () => second.listen({ port: started.port, hostDir: dir, lockFile: path.join(dir, 's2.lock'), strictPort: true }),
      (error) => {
        assert.match(error.message, /不同版本|拒绝复用/)
        assert.match(error.message, /0\.2\.0/)
        assert.match(error.message, /0\.3\.1/)
        return true
      },
    )
  } finally {
    await first.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * 回归 2026-11-08：ppt-workbench 崩溃后留下的 .relay-instance.lock 里 pid 被 Windows
 * 复用给无关进程（BaiduNetdiskUnite），pidAlive 判活让 relay 永远起不来 —— 端口没人
 * 应答却报「已有另一个实例在运行」。锁判活必须以健康端点为准。
 */
test('残留锁：pid 活着但锁里的端口无人应答时接管锁', async () => {
  const dir = mkHostDir()
  const lockFile = path.join(dir, 's.lock')
  const deadPort = await new Promise((resolve) => {
    const probe = net.createServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
  /* pid 用当前进程：保证 pidAlive 为真，模拟「号码被别的进程复用」。 */
  fs.writeFileSync(lockFile, JSON.stringify({
    pid: process.pid, token: 'stale', port: deadPort, timestamp: Date.now() - 60000,
  }))
  const app = makeApp(dir, { version: '0.2.0' })
  try {
    const started = await app.listen({ port: 0, hostDir: dir, lockFile, strictPort: true })
    assert.ok(started.port > 0, '残留锁不应再拦住启动')
  } finally {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('活锁：锁里的端口还在应答时仍然拒绝抢占', async () => {
  const dir = mkHostDir()
  const first = makeApp(dir, { version: '0.2.0' })
  const started = await first.listen({ port: 0, hostDir: dir, lockFile: path.join(dir, 's.lock'), strictPort: true })
  try {
    const second = makeApp(dir, { version: '0.2.0' })
    await assert.rejects(
      () => second.listen({ port: 0, hostDir: dir, lockFile: path.join(dir, 's.lock'), strictPort: true }),
      (error) => {
        assert.match(error.message, /已有另一个实例在运行/)
        return true
      },
    )
  } finally {
    await first.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
