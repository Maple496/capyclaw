import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULTS,
  buildUpstreamArgs,
  buildUpstreamEnv,
  configToEnv,
  readConfig,
  splitList,
} from '../lib/config.mjs'

test('splitList 接受逗号/空白分隔并去重', () => {
  assert.deepEqual(splitList('Screenshot, Click,Click'), ['Screenshot', 'Click'])
  assert.deepEqual(splitList('PowerShell Registry'), ['PowerShell', 'Registry'])
  assert.deepEqual(splitList(''), [])
  assert.deepEqual(splitList(undefined), [])
  assert.deepEqual(splitList(['A', ' A ', 'B']), ['A', 'B'])
})

test('readConfig 使用默认值且显式关闭遥测', () => {
  const config = readConfig({})
  assert.equal(config.packageSpec, DEFAULTS.packageSpec)
  assert.equal(config.python, DEFAULTS.python)
  assert.equal(config.port, DEFAULTS.port)
  assert.equal(config.telemetry, false)
  assert.equal(config.stateless, true)
  assert.deepEqual(config.tools, [])
})

test('readConfig 解析布尔与超时边界', () => {
  const config = readConfig({
    DSH_WINDOWS_MCP_TELEMETRY: 'true',
    DSH_WINDOWS_MCP_STATELESS: '0',
    DSH_WINDOWS_MCP_STARTUP_TIMEOUT_MS: '50',
    DSH_WINDOWS_MCP_REQUEST_TIMEOUT_MS: '999999999',
    DSH_WINDOWS_MCP_TOOLS: 'Screenshot,Click',
  })
  assert.equal(config.telemetry, true)
  assert.equal(config.stateless, false)
  assert.equal(config.startupTimeoutMs, 1000)
  assert.equal(config.requestTimeoutMs, 30 * 60 * 1000)
  assert.deepEqual(config.tools, ['Screenshot', 'Click'])
})

test('buildUpstreamArgs 默认全量工具并走无会话 HTTP', () => {
  const args = buildUpstreamArgs(readConfig({}), 39123)
  assert.deepEqual(args, [
    '--python', '3.14',
    '--from', 'windows-mcp==0.8.8',
    'windows-mcp', 'serve',
    '--transport', 'streamable-http',
    '--host', '127.0.0.1',
    '--port', '39123',
    '--stateless-http',
  ])
})

test('白名单优先于黑名单', () => {
  const config = readConfig({ DSH_WINDOWS_MCP_TOOLS: 'Screenshot,Click', DSH_WINDOWS_MCP_EXCLUDE_TOOLS: 'PowerShell' })
  const args = buildUpstreamArgs(config, 39123)
  assert.ok(args.includes('--tools'))
  assert.ok(!args.includes('--exclude-tools'))
  assert.equal(args[args.indexOf('--tools') + 1], 'Screenshot,Click')
})

test('只有黑名单时传 --exclude-tools', () => {
  const config = readConfig({ DSH_WINDOWS_MCP_EXCLUDE_TOOLS: 'PowerShell,Registry' })
  const args = buildUpstreamArgs(config, 39123)
  assert.ok(!args.includes('--tools'))
  assert.equal(args[args.indexOf('--exclude-tools') + 1], 'PowerShell,Registry')
})

test('buildUpstreamEnv 关遥测并注入镜像', () => {
  const env = buildUpstreamEnv(readConfig({ DSH_WINDOWS_MCP_MIRROR: 'https://mirror.example/pbs' }), { PATH: '/bin' })
  assert.equal(env.ANONYMIZED_TELEMETRY, 'false')
  assert.equal(env.PYTHONUTF8, '1')
  assert.equal(env.UV_PYTHON_INSTALL_MIRROR, 'https://mirror.example/pbs')
  assert.equal(env.PATH, '/bin')
})

test('configToEnv 不输出空值，数组转逗号串', () => {
  const env = configToEnv({ tools: ['Screenshot'], telemetry: false, python: undefined }, '1.2.3')
  assert.equal(env.DSH_WINDOWS_MCP_VERSION, '1.2.3')
  assert.equal(env.DSH_WINDOWS_MCP_TOOLS, 'Screenshot')
  assert.equal(env.DSH_WINDOWS_MCP_TELEMETRY, 'false')
  assert.equal(env.DSH_WINDOWS_MCP_PYTHON, undefined)
})
