/**
 * 会话 profile 目录磁盘回收回归：进程回收（reap）只挂起浏览器，目录从不删→跨重启
 * 越积越多。cleanupSessionDirs 按 mtime TTL 清「不在本进程缓存」的陈旧目录；
 * default / login-vault（共享登录态）与已缓存会话永不删。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createSessionEngines } from '../src/server/session-engines.mjs'

function tmpHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-dircleanup-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const fakeFactory = () => async ({ hostDir }) => ({
  hostDir, running: true, watching: 0, lastActivity: Date.now(),
  status() { return { running: this.running, watching: this.watching, lastActivity: this.lastActivity } },
  async suspend() { this.running = false }, async close() { this.running = false },
})
const age = (p, ms) => { const t = new Date(Date.now() - ms); fs.utimesSync(p, t, t) }

test('TTL 清理：只删陈旧且非缓存会话目录，default/login-vault/缓存/新鲜目录保留', async (t) => {
  const home = tmpHome(t)
  const engines = createSessionEngines({
    hostDir: home, config: { sessionDirTtlMs: 1000, idleTimeoutMs: 0, maxRunningEngines: 0, reapIntervalMs: 60000 },
    createEngine: fakeFactory(),
  })
  t.after(() => engines.closeAll())
  await engines.forSession('live') // 进入缓存
  const root = path.join(home, 'sessions')
  for (const name of ['live', 'stale-old', 'fresh', 'default', 'login-vault']) {
    fs.mkdirSync(path.join(root, name), { recursive: true })
  }
  age(path.join(root, 'live'), 5000)        // 陈旧但在缓存 → 保护
  age(path.join(root, 'stale-old'), 5000)   // 陈旧且非缓存 → 删
  age(path.join(root, 'default'), 5000)     // 陈旧但受保护 → 留
  age(path.join(root, 'login-vault'), 5000) // 陈旧但受保护 → 留
  // fresh 保持新 mtime

  const { removed } = await engines.cleanupSessionDirsNow()
  assert.equal(removed, 1, '只应删 stale-old 一个')
  assert.equal(fs.existsSync(path.join(root, 'stale-old')), false)
  for (const keep of ['live', 'fresh', 'default', 'login-vault']) {
    assert.equal(fs.existsSync(path.join(root, keep)), true, `${keep} 必须保留`)
  }
})

test('sessionDirTtlMs<=0 关闭磁盘清理', async (t) => {
  const home = tmpHome(t)
  const engines = createSessionEngines({
    hostDir: home, config: { sessionDirTtlMs: 0, idleTimeoutMs: 0, maxRunningEngines: 0, reapIntervalMs: 60000 },
    createEngine: fakeFactory(),
  })
  t.after(() => engines.closeAll())
  const root = path.join(home, 'sessions')
  fs.mkdirSync(path.join(root, 'ancient'), { recursive: true })
  age(path.join(root, 'ancient'), 10 * 24 * 3600 * 1000)
  const { removed } = await engines.cleanupSessionDirsNow()
  assert.equal(removed, 0)
  assert.equal(fs.existsSync(path.join(root, 'ancient')), true)
})