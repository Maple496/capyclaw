import assert from 'node:assert/strict'
import test from 'node:test'

import { PORT, apply, inject, name, spec } from '../plugin.mjs'

test('ABI 入口：单 runtime-driver，端口与健康路径固定', () => {
  assert.equal(name, 'windows-control')
  assert.deepEqual([...inject], ['os'])
  assert.equal(typeof apply, 'function')
  assert.equal(PORT, 39660)
  assert.equal(spec.implements.length, 1)

  const driver = spec.implements[0]
  assert.equal(driver.kind, 'runtime-driver@1')
  assert.equal(driver.id, 'windows-control-relay')
  assert.equal(driver.entry, './server/relay.mjs')
  assert.equal(driver.port, 39660)
  assert.equal(driver.health.path, '/healthz')
})

test('config → relay 环境变量在 ABI 层可用', () => {
  const driver = spec.implements[0]
  const env = driver.env({ config: { tools: ['Screenshot'], telemetry: false } })
  assert.equal(env.DSH_WINDOWS_MCP_TOOLS, 'Screenshot')
  assert.equal(env.DSH_WINDOWS_MCP_TELEMETRY, 'false')
})
