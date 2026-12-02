/**
 * 重新生成契约基线（scripts/gates/contract-baseline/<id>.json）。
 *
 * 基线 = 已评审的工具契约面（剥离 packageVersion/contractVersion，见 contract-surface.mjs）。
 * gate:mcp 拿拼装产物与它对账，任何漂移即失败。有意的契约变更（增删工具、改参数/文案，
 * 哪怕同 major）评审后跑本命令更新基线并提交——基线文件的 git diff 就是评审材料。
 *
 * 前置：npm run assemble（读拼装 workbench 内的契约快照，真实可安装形态）。
 * 用法：npm run contract:baseline
 */
import fs from 'node:fs'
import path from 'node:path'
import { BRIDGES } from '../../tooling/build/bridges.mjs'
import { ROOT } from '../e2e/harness.mjs'
import { contractSurface } from './contract-surface.mjs'

const outDir = path.join(ROOT, 'scripts', 'gates', 'contract-baseline')
fs.mkdirSync(outDir, { recursive: true })
let updated = 0
for (const bridge of BRIDGES) {
  const id = bridge.id
  const file = path.join(ROOT, 'artifacts', 'suites', id, 'package', 'node_modules', '@capyclaw', `${id}-workbench`, 'contract', `${id}-contract.json`)
  if (!fs.existsSync(file)) {
    console.error(`· 跳过 ${id}：缺拼装契约快照（先 npm run assemble）`)
    continue
  }
  const surface = contractSurface(JSON.parse(fs.readFileSync(file, 'utf8')))
  fs.writeFileSync(path.join(outDir, `${id}.json`), JSON.stringify(surface, null, 2) + '\n')
  console.log(`✓ 基线已更新 ${id}：tools=${surface.tools.length} → scripts/gates/contract-baseline/${id}.json`)
  updated++
}
if (!updated) {
  console.error('没有更新任何基线：拼装产物全缺（先 npm run assemble）')
  process.exit(1)
}
