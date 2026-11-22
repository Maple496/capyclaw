import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { resolveTarget } from '../lib/url.mjs'

const clean = {}
const tmp = mkdtempSync(join(tmpdir(), 'port-sidebar-url-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

test('默认回退到 127.0.0.1:39600/', () => {
  const r = resolveTarget({}, clean)
  assert.equal(r.url, 'http://127.0.0.1:39600/')
  assert.equal(r.restoreOnBoot, true)
  assert.equal(r.keepAlive, true)
})

test('config.url 优先于环境变量与端口', () => {
  const r = resolveTarget({ url: 'https://example.com/app' }, { DSH_PORT_SIDEBAR_URL: 'http://other:1/', DSH_PORT_SIDEBAR_PORT: '9999' })
  assert.equal(r.url, 'https://example.com/app')
})

test('环境变量 URL 优先于端口', () => {
  const r = resolveTarget({}, { DSH_PORT_SIDEBAR_URL: 'http://env-host:8080/x' })
  assert.equal(r.url, 'http://env-host:8080/x')
})

test('config.port 优先于环境变量端口；host/path 可配', () => {
  const r = resolveTarget({ port: 1234, host: '0.0.0.0', path: 'panel' }, { DSH_PORT_SIDEBAR_PORT: '9999' })
  assert.equal(r.url, 'http://0.0.0.0:1234/panel')
})

test('环境变量端口生效', () => {
  const r = resolveTarget({}, { DSH_PORT_SIDEBAR_PORT: '4567' })
  assert.equal(r.url, 'http://127.0.0.1:4567/')
})

test('service 走 discovery：running 才取 url', () => {
  const file = join(tmp, 'services.json')
  writeFileSync(file, JSON.stringify({ services: { demo: { url: 'http://127.0.0.1:7777/', state: 'running' } } }))
  const r = resolveTarget({ service: 'demo' }, { DSH_DISCOVERY_FILE: file })
  assert.equal(r.url, 'http://127.0.0.1:7777/')
})

test('service 未 running → 回退端口', () => {
  const file = join(tmp, 'services-stopped.json')
  writeFileSync(file, JSON.stringify({ services: { demo: { url: 'http://127.0.0.1:7777/', state: 'stopped' } } }))
  const r = resolveTarget({ service: 'demo', port: 5555 }, { DSH_DISCOVERY_FILE: file })
  assert.equal(r.url, 'http://127.0.0.1:5555/')
})

test('discovery 文件缺失 → 回退端口', () => {
  const r = resolveTarget({ service: 'demo' }, { DSH_DISCOVERY_FILE: join(tmp, 'nope.json') })
  assert.equal(r.url, 'http://127.0.0.1:39600/')
})

test('非 http/https 协议被拒绝', () => {
  assert.equal(resolveTarget({ url: 'ftp://x/y' }, clean), undefined)
  assert.equal(resolveTarget({ url: 'file:///etc/passwd' }, clean), undefined)
})

test('restoreOnBoot / keepAlive 环境变量覆盖', () => {
  assert.equal(resolveTarget({}, { DSH_PORT_SIDEBAR_RESTORE: 'off' }).restoreOnBoot, false)
  assert.equal(resolveTarget({}, { DSH_PORT_SIDEBAR_KEEP_ALIVE: '0' }).keepAlive, false)
  assert.equal(resolveTarget({ keepAlive: false }, {}).keepAlive, false)
  assert.equal(resolveTarget({ restoreOnBoot: false }, {}).restoreOnBoot, false)
  // 环境变量显式开启覆盖 config 关闭
  assert.equal(resolveTarget({ keepAlive: false }, { DSH_PORT_SIDEBAR_KEEP_ALIVE: 'on' }).keepAlive, true)
})
