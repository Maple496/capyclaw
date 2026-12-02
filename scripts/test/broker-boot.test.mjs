/**
 * broker 插件（cordis 入口）的启动契约用例。
 *
 * 生产事故的根因之一：`apply` 是 fire-and-forget，MCP 客户端在 relay 就绪前就去连。
 * 这里把新契约钉死：
 *   B1 配置 awaitBootMs → 激活必须等到服务就绪（有界，不超过该值）。
 *   B2 默认不阻塞 → `ready` 仍然可等待，且明确早于 apply 返回（非阻塞语义不变）。
 *   B3 服务起不来 → apply 不抛错（降级），但 `ready` 必须报告失败原因。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { installReaper } from './fixtures/reap.mjs'

installReaper()

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const BROKER_HOST = path.join(ROOT, 'layers/l1-drivers/capyclaw-service-broker/lib/host.mjs')
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'flaky-workbench.mjs')

const { apply } = await import(pathToFileURL(BROKER_HOST).href)

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

function writeManifest(dir, { port, mode = 'ok', delay = 0 }) {
  const manifest = path.join(dir, 'services.json')
  fs.writeFileSync(manifest, JSON.stringify({
    services: [{
      id: 'test-workbench',
      cmd: [process.execPath, FIXTURE, '--port', String(port), '--mode', mode, '--delay', String(delay)],
      ports: { main: port },
      url: 'http://127.0.0.1:${PORT}',
      healthPath: '/healthz',
      keepAlive: true,
    }],
  }, null, 2))
  return manifest
}

function makeCtx() {
  const provided = {}
  return {
    provided,
    provide(key, value) {
      provided[key] = value
      return () => { delete provided[key] }
    },
  }
}

async function health(port) {
  const res = await fetch(`http://127.0.0.1:${port}/healthz`)
  return res.json()
}

test('B1 awaitBootMs：激活等到服务就绪后才返回', async (t) => {
  const dir = tmp(t, 'boot-await')
  const port = await freePort()
  const manifest = writeManifest(dir, { port, delay: 700 })
  const ctx = makeCtx()

  const startedAt = Date.now()
  await apply(ctx, {
    manifest,
    discoveryPath: path.join(dir, 'services.json'),
    logDir: path.join(dir, 'logs'),
    awaitBootMs: 8000,
  })
  const elapsed = Date.now() - startedAt

  const broker = ctx.provided.serviceBroker
  assert.ok(broker, 'ctx.serviceBroker 必须被提供')
  const state = broker.bootState()
  assert.equal(state.done, true, 'apply 返回时开机清单必须已完成')
  assert.equal(state.ok, true)
  assert.ok(elapsed >= 700, `必须真的等到慢启动服务就绪，实际 ${elapsed}ms`)

  const body = await health(port)
  assert.equal(body.ok, true, 'apply 返回时健康端点必须已可用')
  t.after(() => broker.stop('test-workbench'))
})

test('B2 默认非阻塞：apply 立即返回，ready 仍可等待到就绪', async (t) => {
  const dir = tmp(t, 'boot-nonblock')
  const port = await freePort()
  const manifest = writeManifest(dir, { port, delay: 1500 })
  const ctx = makeCtx()

  const startedAt = Date.now()
  await apply(ctx, {
    manifest,
    discoveryPath: path.join(dir, 'services.json'),
    logDir: path.join(dir, 'logs'),
  })
  const applyMs = Date.now() - startedAt
  assert.ok(applyMs < 1200, `默认不得阻塞激活，实际 ${applyMs}ms`)

  const broker = ctx.provided.serviceBroker
  assert.ok(broker.ready, '必须暴露 ready promise 给需要确定性的调用方')
  const state = await broker.ready
  assert.equal(state.ok, true)

  const body = await health(port)
  assert.equal(body.ok, true)
  t.after(() => broker.stop('test-workbench'))
})

test('B3 服务起不来：apply 降级不抛错，ready 报告失败', async (t) => {
  const dir = tmp(t, 'boot-crash')
  const port = await freePort()
  const manifest = writeManifest(dir, { port, mode: 'crash' })
  const ctx = makeCtx()

  await apply(ctx, {
    manifest,
    discoveryPath: path.join(dir, 'services.json'),
    logDir: path.join(dir, 'logs'),
    awaitBootMs: 8000,
  })

  const broker = ctx.provided.serviceBroker
  const state = await broker.ready
  assert.equal(state.ok, false, '必须明确报告启动失败')
  assert.ok(state.errors.length > 0, '必须给出失败原因')
  assert.match(JSON.stringify(state.errors), /健康检查通过前退出/)

  const log = path.join(dir, 'logs', 'service-test-workbench.log')
  assert.ok(fs.existsSync(log), '失败现场必须留下日志')
  assert.match(fs.readFileSync(log, 'utf8'), /simulated crash before listen/)
})

test('B4 awaitBootMs 有界：服务永远不就绪时，激活不得被拖住', async (t) => {
  const dir = tmp(t, 'boot-hang')
  const port = await freePort()
  const manifest = writeManifest(dir, { port, mode: 'hang' })
  const ctx = makeCtx()

  const startedAt = Date.now()
  await apply(ctx, {
    manifest,
    discoveryPath: path.join(dir, 'services.json'),
    logDir: path.join(dir, 'logs'),
    awaitBootMs: 1200,
    waitMs: 3000,
  })
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 4000, `有限等待必须封顶在 awaitBootMs 附近，实际 ${elapsed}ms`)

  const broker = ctx.provided.serviceBroker
  const state = await broker.ready
  assert.equal(state.ok, false, '永远不就绪的服务必须被判定为失败')
  assert.match(JSON.stringify(state.errors), /未通过健康检查/)

  const log = path.join(dir, 'logs', 'service-test-workbench.log')
  assert.ok(fs.existsSync(log), '病态服务也必须留下日志')
  assert.match(fs.readFileSync(log, 'utf8'), /hanging without listening/)
})