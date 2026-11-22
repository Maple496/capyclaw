/* 核对安装产物：新行为（deck-rebased）在，旧行为（deck-drift / driftPayload）不在。 */
import { readFileSync } from 'node:fs'

const base = 'A/artifacts/suites/ppt/package/node_modules/@capyclaw/ppt-workbench/'
const editorBase = 'A/artifacts/suites/ppt/package/node_modules/@capyclaw/ppt-editor/'
const route = readFileSync(base + 'server/routes/manuscript.mjs', 'utf8')
const instr = readFileSync(base + 'server/mcp/instructions.mjs', 'utf8')
const app = readFileSync(editorBase + 'app.js', 'utf8')

const checks = [
  ['route 含 deck-rebased', route.includes('deck-rebased')],
  ['route 不再有 deck-drift', !route.includes('deck-drift')],
  ['route 不再搬视觉层', !route.includes('applyPresentation')],
  ['instructions 含「视觉也在稿件里」', instr.includes('视觉也在稿件里')],
  ['instructions 不再提 deck-drift', !instr.includes('deck-drift')],
  ['app.js 含 deck-rebased', app.includes('deck-rebased')],
  ['app.js 不再有 driftPayload', !app.includes('driftPayload')],
  ['app.js 版本号 app-v20261109', readFileSync(editorBase + 'index.html', 'utf8').includes('app-v20261109.js')],
]
for (const [name, ok] of checks) console.log((ok ? 'PASS ' : 'FAIL ') + name)
process.exit(checks.every(([, ok]) => ok) ? 0 : 1)
