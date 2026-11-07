/**
 * @capyclaw/windows-control：foundation ABI 入口。
 *
 * 只声明一个 runtime-driver：由 service-broker 拉起 server/relay.mjs，
 * 再由 relay 托管 windows-mcp 的 Python 进程。插件本身不 spawn、不监听端口，
 * 生命周期、健康检查和回收都归内核。
 */
import { createRequire } from 'node:module'

import { createPlugin, runtimeDriver } from '@capyclaw/foundation/abi'
import { DEFAULTS, configToEnv } from './lib/config.mjs'

const require = createRequire(import.meta.url)
const pkg = require('./package.json')

/** 对外端口；cordis.patch.yml 里的 dsh-mcp-client URL 必须与此一致。 */
export const PORT = DEFAULTS.port

export const { name, inject, apply, spec } = createPlugin({
  name: 'windows-control',
  description: '托管 windows-mcp 并通过 MCP 暴露 Windows 桌面工具',
  implements: [
    runtimeDriver({
      id: 'windows-control-relay',
      entry: './server/relay.mjs',
      port: PORT,
      health: { path: '/healthz', timeoutMs: 5000 },
      restart: { max: 3, backoffMs: 1000 },
      env: ({ config }) => configToEnv(config, pkg.version),
    }),
  ],
}, import.meta.url)
