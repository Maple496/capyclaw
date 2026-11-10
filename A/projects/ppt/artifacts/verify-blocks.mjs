/* 安装产物核对：确认 2.5.44 的三类新版式真的进了产物。 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const base = 'A/artifacts/suites/ppt/package/node_modules/@capyclaw/ppt-workbench/'
const read = (p) => readFileSync(join(base, p), 'utf8')
const checks = [
  ['deck-layout 有 layoutTable', read('core/deck-layout.js').includes('function layoutTable')],
  ['deck-layout 有 layoutChart', read('core/deck-layout.js').includes('function layoutChart')],
  ['deck-layout 有 layoutFormula', read('core/deck-layout.js').includes('function layoutFormula')],
  ['deck-layout 分发 table', read('core/deck-layout.js').includes("case 'table'")],
  ['parse 支持 ```chart 围栏', read('core/manuscript/parse.mjs').includes('FENCE_LANGS')],
  ['compile 解析 chart 围栏', read('core/manuscript/compile.mjs').includes('parseChartFence')],
  ['capability layout 含 chart', read('server/tools/capabilities/manuscript.mjs').includes("'chart'")],
  ['compose layout enum 含 formula', read('server/tools/capabilities/compose.mjs').includes("'formula'")],
  ['instructions 教 chart 围栏', read('server/mcp/instructions.mjs').includes('```chart')],
]
let fail = 0
for (const [name, ok] of checks) {
  if (!ok) fail++
  console.log(`${ok ? '✓' : '✗'} ${name}`)
}
console.log(fail ? `\n${fail} 项未通过` : '\n全部通过')
process.exit(fail ? 1 : 0)
