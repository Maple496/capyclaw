/**
 * 挂载冒烟（非 node --test）：用真实 toolHost/serviceHost 走一遍 lib/host.mjs 的 setup()
 * （workbench@1 宿主包模式），验证 suite-kit 舵水在 unkernel 上成立：
 * 业务运行时创建、前缀路由、工具注册表、描述符面；「面」的装配由内核适配器负责——
 * 冒烟里手工模拟适配器两步（registerWithDsh + publishDescriptors），确认业务句柄可被标准面消费。
 *
 * 不启动 Linux 内核：只验证装载与注册契约，真实 VM 由 test/kernel.e2e.test.mjs 覆盖。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { setup } from '../lib/host.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unkernel-mount-smoke-'))
const toolHost = createToolHost({})
const serviceHost = createServiceHost({ hostDir: tmp })
const registered = new Map()
const routes = new Map()
const tools = {
  register(tool) {
    registered.set(tool.name, tool)
    return () => { registered.delete(tool.name) }
  },
}
const webServer = {
  register({ kind, path: p, handler }) {
    const key = `${kind}:${p}`
    if (routes.has(key)) throw new Error(`duplicate route ${key}`)
    routes.set(key, handler)
    return () => { routes.delete(key) }
  },
}
const log = { info() {}, warn: (...args) => console.warn('[warn]', ...args) }

/* 内核端口最小拼装：本冒烟不需要 exec/files；profileContext 供数据目录解析。 */
const osPort = { exec: null, files: null }
const host = {
  toolHost,
  serviceHost,
  webServer,
  tools,
  systemPrompt: { section: () => () => {} },
  profileContext: { dir: tmp },
}

const app = await setup({ host, os: osPort, log, config: { mountPath: '/capyclaw/linux' } })
/* 模拟内核 workbench@1 适配器的两步面装配 */
const releaseTools = toolHost.registerWithDsh({ tools }, app.registry, { domain: 'unkernel' })
const descriptors = await app.publishDescriptors({ baseUrl: app.url })
await new Promise((resolve) => setTimeout(resolve, 100))

const names = [...registered.keys()]
console.log('registered tools:', names.length, names.join(','))
console.log('routes:', [...routes.keys()].join(','))
console.log('descriptors:', (descriptors.names || []).join(','))
if (!registered.has('linux_term_exec')) {
  console.error('FAIL: 未注册工具 linux_term_exec')
  process.exitCode = 1
}
console.log('linux_term_exec:', typeof registered.get('linux_term_exec')?.execute)

/* 不执行 linux_term_exec：它会真启动 wasm Linux（成组/e2e 才覆盖），这里只验装载契约。 */
const hostInfo = app.hostInfo()
console.log('hostInfo:', JSON.stringify(hostInfo).slice(0, 400))

releaseTools?.()
await app.dispose?.()
