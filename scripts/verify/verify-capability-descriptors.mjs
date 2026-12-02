/**
 * 统一能力描述符覆盖验证（Phase2）：把真实套件契约映射成统一描述符并校验。
 * 跑法（workspace 根）：node scripts/verify/verify-capability-descriptors.mjs
 * 证明：同一 schema 覆盖 interface（ppt）与 browser（browser）两种操控模式，
 * 编排器按 consumes/produces 类型链式匹配，不认套件。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  validateCapabilityCatalog, fromContractTool, findProducers, canConsume,
} from '../../layers/l2-libraries/capyclaw-suite-kit/src/capability.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'))

const browserContract = readJson('layers/l3-suites/browser/contract/browser-contract.json')
const pptContract = readJson('layers/l3-suites/ppt/contract/ppt-contract.json')

const catalog = []
for (const tool of browserContract.tools) {
  catalog.push(fromContractTool(tool, { suite: 'browser', controlMode: 'browser' }))
}
for (const tool of pptContract.tools) {
  const extra = tool.name === 'ppt_export_pptx'
    ? { capability: 'artifact.export', consumes: ['artifact:deck'], produces: ['artifact:file/pptx'] }
    : tool.name === 'ppt_image'
      ? { capability: 'artifact.ingest', consumes: ['artifact:image/*'], produces: [] }
      : {}
  catalog.push(fromContractTool(tool, { suite: 'ppt', controlMode: 'interface', ...extra }))
}
/* 组合能力示例：对外发布（browser 模式、不可逆 → 强制确认闸） */
catalog.push({
  name: 'bilibili.publish', suite: 'browser', controlMode: 'browser', kind: 'write',
  capability: 'external.publish', consumes: ['artifact:file/*', 'meta:title', 'meta:desc'],
  produces: ['result:url'], auth: 'bilibili:login', risk: 'high', confirm: true,
})

const report = validateCapabilityCatalog(catalog)
if (!report.ok) {
  console.error('描述符校验失败：\n' + report.errors.join('\n'))
  process.exit(1)
}
const producers = findProducers(catalog, 'artifact:file/pptx')
assert.ok(producers.some((d) => d.name === 'ppt_export_pptx'), 'ppt 导出被按类型发现')
const publish = catalog.find((d) => d.name === 'bilibili.publish')
assert.equal(canConsume(publish, ['artifact:file/pptx', 'meta:title', 'meta:desc']), true)

console.log(`DESCRIPTORS PASS: ${catalog.length} 个能力（browser ${browserContract.tools.length} + ppt ${pptContract.tools.length} + 组合 1）全部合法`)
console.log(`  类型发现 artifact:file/pptx → ${producers.map((d) => d.name).join(', ')}`)
console.log(`  链式匹配 ppt 导出 → bilibili 发布（含 meta）= ${canConsume(publish, ['artifact:file/pptx', 'meta:title', 'meta:desc'])}`)
if (report.warnings.length) console.log(`  warnings: ${report.warnings.length}（词表外词条，可扩展）`)
