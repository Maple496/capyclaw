/**
 * D 集一条命令走完：同步组件 → 重建 core → 自检 → 出 zip → 重建索引。
 *
 *   node D/scripts/sync.mjs            # 全流程
 *   node D/scripts/sync.mjs --check    # 只校验（不写盘），CI/提交前用
 *
 * 为什么要有这个脚本：组件代码的源在 C/packages，D 里的产物是复制品。复制这一步
 * 一旦漏跑，D 发出去的 core 就会带着旧组件——而 core 的 zip 是实体化依赖，
 * 装 core 的人才不会去 npm 重新拉组件。所以「同步」必须是原子的、有自检的。
 */
import { execFileSync } from 'node:child_process'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const CHECK = process.argv.includes('--check')

const STEPS = [
  ['同步组件', ['D/scripts/sync-components.mjs']],
  ['重建 core', ['D/projects/capyclaw-core/build/build.mjs']],
  ['自检', ['D/scripts/verify.mjs']],
]

if (!CHECK) {
  STEPS.push(['出 zip', ['D/scripts/release.mjs']])
}

for (const [label, args] of STEPS) {
  process.stdout.write(`\n── ${label} ──\n`)
  execFileSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' })
}

console.log(`\n✓ D 集${CHECK ? '自检' : '同步并发布'}完成`)
if (!CHECK) console.log('  索引：D/index.json；profile 切换见 D/README.md')
