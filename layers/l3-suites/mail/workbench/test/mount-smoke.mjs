/**
 * 挂载冒烟（非 node --test）：用真实 toolHost/serviceHost 走一遍
 * lib/host.mjs 的 setup()（workbench@1 宿主包模式）。
 *
 * 目的：验证 suite-kit 胶水（业务运行时启动、前缀路由、工具注册表）在本套件上成立，
 * 并且「面」的装配（工具/描述符/自检/表面）由内核适配器负责——冒烟里手工模拟适配器
 * 的两步（registerWithDsh + publishDescriptors），确认业务句柄可被标准面消费。
 *
 * 需要真实 himalaya 二进制 + maildir fixture；通过环境变量传入：
 *   HIMALAYA_BIN=... HIMALAYA_CONFIG=... node test/mount-smoke.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { setup } from '../lib/host.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-mount-smoke-'))
const toolHost = createToolHost({})
const serviceHost = createServiceHost({ hostDir: tmp })
const registered = new Map()
const routes = new Map()
const tools = {
  register(tool) { registered.set(tool.name, tool); return () => { registered.delete(tool.name) } },
}
const webServer = {
  register({ kind, path: p, handler }) {
    const key = `${kind}:${p}`
    if (routes.has(key)) throw new Error(`duplicate route ${key}`)
    routes.set(key, handler)
    return () => { routes.delete(key) }
  },
}
const log = { info() {}, warn: (...a) => console.warn('[warn]', ...a) }

/* 内核端口的最小拼装：exec（himalaya CLI）+ files（可选，冒烟不接 fileCenter）。 */
const osPort = { exec: { spawn }, files: null }
const host = { toolHost, serviceHost, webServer, tools, systemPrompt: { section: () => () => {} } }

const app = await setup({ host, os: osPort, log, config: { mountPath: '/capyclaw/mail' } })
/* 模拟内核 workbench@1 适配器的两步面装配 */
const releaseTools = toolHost.registerWithDsh({ tools }, app.registry, { domain: 'mail' })
const descriptors = app.publishDescriptors({ baseUrl: app.url })
await new Promise((r) => setTimeout(r, 100))

const names = [...registered.keys()]
console.log('registered tools:', names.length, names.join(','))
console.log('routes:', [...routes.keys()].join(','))
console.log('descriptors:', (descriptors.names || []).join(','))

const status = registered.get('mail_status')
if (!status) {
  console.error('FAIL: mail_status 未注册')
  releaseTools?.()
  await app.dispose?.()
  process.exit(1)
}
const result = await status.execute({}, {})
const text = result?.content?.[0]?.text || JSON.stringify(result)
console.log('mail_status:', text.slice(0, 400))

const list = registered.get('mail_list')
const listed = await list.execute({ mailbox: 'inbox', pageSize: 5 }, {})
console.log('mail_list:', (listed?.content?.[0]?.text || '').slice(0, 300))

releaseTools?.()
await app.dispose?.()
console.log('OK')
process.exit(0)
