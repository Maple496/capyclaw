/**
 * 从 workbench 工具注册表生成 skill 契约快照（skill/contract/rsp-contract.json）。
 * 形状对齐 browser-contract.json：{contractVersion,packageVersion,toolCount,tools:[{name,kind,since,capability,description,inputSchema}],features,capabilities}。
 * 运行：node workbench/scripts/build-contract.mjs
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createRspCapabilities } from '../lib/tools.mjs'
import { RspManager } from '../lib/manager.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const toolHost = createToolHost({})
const manager = new RspManager({ hostDir: path.join(os.tmpdir(), 'rsp-contract-build') })
const capabilities = createRspCapabilities({ toolHost, manager, config: {} })
const registry = toolHost.createRegistry(capabilities)

const report = toolHost.createCapabilityReport({
  tools: registry.TOOLS,
  toolMeta: registry.TOOL_META,
  features: registry.FEATURES,
  capabilities: registry.CAPABILITIES,
  contractVersion: '0.1.0',
  packageVersion: '0.1.0',
})

// 契约快照带上 description + inputSchema（createCapabilityReport 默认只给 name/kind/since/capability）。
const byName = new Map(registry.TOOLS.map((t) => [t.name, t]))
report.tools = report.tools.map((t) => ({
  ...t,
  description: byName.get(t.name)?.description || '',
  inputSchema: byName.get(t.name)?.inputSchema || { type: 'object', properties: {} },
}))

const out = path.resolve(here, '../../skill/contract/rsp-contract.json')
mkdirSync(path.dirname(out), { recursive: true })
writeFileSync(out, JSON.stringify(report, null, 2) + '\n')
console.log('wrote', out, '| toolCount', report.toolCount, '| tools:', report.tools.map((t) => t.name).join(', '))
await manager.close()