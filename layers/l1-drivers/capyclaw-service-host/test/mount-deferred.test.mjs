/**
 * 前缀被占（duplicate prefix route）不得升级成宿主致命错误。
 *
 * 回归 2026-11-27：桌面端 canvas-suite 热启用后，任意一次 bundle 热切换都会让 DSH 整图重组，
 * 旧 fiber 的 async dispose 还没释放 `/capyclaw/canvas` 前缀，新实例 register 撞上它抛
 * `duplicate prefix route`；本函数直接 throw ⇒ cordis `fatal load failure` ⇒ 宿主进程退出，
 * profile 随后被 DSH 降级成只剩 base。
 *
 * 期望：同一前缀被占是可恢复时序问题 —— 阶梯重试，仍被占则降级挂载（旧实例继续服务）
 * 并后台补挂；只有**非**重复前缀错误才允许抛。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createServiceApp } from '../src/index.mjs'

const mkDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'service-host-mount-'))

const dupError = (prefix) => new Error(`webserver: duplicate prefix route "${prefix}"`)

function makeApp() {
  return createServiceApp({ id: 'demo-service', title: 'Demo', version: '0.1.0', contractVersion: '1.0.0', health: () => ({}) })
}

function readLedger(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { return null }
  }).filter(Boolean)
}

test('前缀一直被占：listen 降级返回、不抛，healthz 暴露 mountDeferred', async () => {
  const dir = mkDir()
  const ledgerFile = path.join(dir, 'ledger.jsonl')
  const prefix = '/capyclaw/canvas'
  const app = makeApp()
  let calls = 0
  const webServer = {
    port: 18765,
    register() { calls += 1; throw dupError(prefix) },
  }
  try {
    const started = await app.listen({ webServer, basePath: prefix, ledgerFile })
    assert.equal(started.url, `http://127.0.0.1:18765${prefix}`)
    assert.equal(started.deferred, true, '降级挂载必须在返回值里说明')
    assert.match(started.deferredReason, /duplicate prefix route/)
    assert.equal(app.running, true, '降级后句柄仍归本实例，close() 必须幂等')
    assert.ok(calls >= 2, `应至少重试一次（实际 ${calls} 次）`)

    const health = await app.health()
    assert.equal(health.mountDeferred.mountPath, prefix)
    assert.match(health.mountDeferred.reason, /duplicate prefix route/)

    const entries = readLedger(ledgerFile)
    const deferred = entries.find((entry) => entry.action === 'mount-deferred')
    assert.ok(deferred, '台账里必须有 mount-deferred')
    assert.equal(deferred.code, 'prefix-held')
    assert.equal(deferred.mountPath, prefix)
    /* 降级挂载必须走 degraded 通道：上层的健康摘要把 degraded 单独计数（「在用，但跑的是旧实例，
     * 需要重启」），记成普通 error 会被淹没成一条噪音。 */
    assert.equal(deferred.degraded, true, '降级挂载必须标记 degraded')
    /* 不能记成 fatal 级别的 listen-error：这是可恢复降级，不是启动失败。 */
    assert.equal(entries.some((entry) => entry.action === 'listen-error'), false)
  } finally {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('旧 fiber 稍后释放前缀：重试内成功，不算降级', async () => {
  const dir = mkDir()
  const prefix = '/capyclaw/ppt'
  const app = makeApp()
  let calls = 0
  const webServer = {
    port: 18766,
    register() {
      calls += 1
      if (calls <= 2) throw dupError(prefix)
      return () => {}
    },
  }
  try {
    const started = await app.listen({ webServer, basePath: prefix, ledgerFile: path.join(dir, 'l.jsonl') })
    assert.equal(calls, 3, '第三次注册应成功')
    assert.equal(started.deferred, undefined, '重试成功后不得标记降级')
    const health = await app.health()
    assert.equal(health.mountDeferred, undefined)
  } finally {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('非「前缀被占」的注册错误照旧抛出（不许吞掉真故障）', async () => {
  const dir = mkDir()
  const app = makeApp()
  const webServer = {
    port: 18767,
    register() { throw new Error('webserver: handler 必须是函数') },
  }
  try {
    await assert.rejects(
      () => app.listen({ webServer, basePath: '/capyclaw/rsp', ledgerFile: path.join(dir, 'l.jsonl') }),
      (error) => {
        assert.match(error.message, /handler 必须是函数/)
        return true
      },
    )
  } finally {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('降级后旧实例释放：后台补挂恢复，台账记 mount-recovered', async () => {
  const dir = mkDir()
  const ledgerFile = path.join(dir, 'ledger.jsonl')
  const prefix = '/capyclaw/mail'
  const app = makeApp()
  let calls = 0
  const webServer = {
    port: 18768,
    register() {
      calls += 1
      /* 阶梯重试 5 次全占，第 6 次（后台补挂第一轮）才释放 */
      if (calls <= 5) throw dupError(prefix)
      return () => {}
    },
  }
  try {
    const started = await app.listen({ webServer, basePath: prefix, ledgerFile })
    assert.equal(started.deferred, true)

    const deadline = Date.now() + 8000
    let health = await app.health()
    while (health.mountDeferred && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      health = await app.health()
    }
    assert.equal(health.mountDeferred, undefined, '后台补挂应在时限内恢复')
    const recovered = readLedger(ledgerFile).find((entry) => entry.action === 'mount-recovered')
    assert.ok(recovered, '台账里必须有 mount-recovered')
    assert.equal(recovered.ok, true)
  } finally {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('识别的是「前缀已被占用」这件事，不是某一句文案', async () => {
  const dir = mkDir()
  /* 另一种措辞：同样代表「这个前缀已经有主」，必须降级而不是抛。 */
  const app = makeApp()
  const webServer = {
    port: 18769,
    register() { throw new Error('webserver: prefix "/capyclaw/rsp" has already been registered') },
  }
  try {
    const started = await app.listen({ webServer, basePath: '/capyclaw/rsp', ledgerFile: path.join(dir, 'a.jsonl') })
    assert.equal(started.deferred, true, '换措辞也必须降级')
  } finally {
    await app.close()
  }

  /* 反向：只是消息里带 "prefix" 的**真配置错误**，不许被当成前缀冲突吞掉。 */
  const app2 = makeApp()
  const badWebServer = {
    port: 18770,
    register() { throw new Error('webserver: prefix must start with "/"') },
  }
  try {
    await assert.rejects(
      () => app2.listen({ webServer: badWebServer, basePath: '/capyclaw/rsp', ledgerFile: path.join(dir, 'b.jsonl') }),
      /prefix must start with/,
    )
  } finally {
    await app2.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

/* 回归 2026-12-14：DSH 0.3.0-rc.1 升级后 webServer 路由默认 `auth: 'required'`，只认桌面
 * 会话 cookie（桌面端 `dsh-desktop-session`，只在 Electron 主进程与浏览器里）。工作台桥客户端
 * 是纯 Node fetch，没有 cookie ⇒ 所有 ppt/canvas 工具 401。嵌入式挂载必须显式声明 anonymous。 */
test('嵌入式前缀挂载显式声明 auth: anonymous（DSH 0.2.2+ 默认 required）', async () => {
  const dir = mkDir()
  const seen = []
  const app = makeApp()
  const webServer = {
    port: 18771,
    register(route) { seen.push(route); return () => {} },
  }
  try {
    await app.listen({ webServer, basePath: '/capyclaw/ppt', ledgerFile: path.join(dir, 'l.jsonl') })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].kind, 'prefix')
    assert.equal(seen[0].path, '/capyclaw/ppt')
    assert.equal(seen[0].auth, 'anonymous', '无 cookie 的 AI 侧桥客户端必须能通过路由准入')
  } finally {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
