#!/usr/bin/env node
/**
 * 发布流水线编排（原 package.json 里 12 段 && 一行流的脚本化收口）。
 *
 * 三种交付物一次生成：dist/A|B|C/*.zip、dist/index.json、dist/source/*.zip。
 * 只做三处收敛：
 *   - 尾随 gen-registry 的第二次 --check 去掉（写完立即查必过，属冗余；
 *     registry 一致性由 check-registry / e2e L1 常态把关）；
 *   - 整源包（bundle）与源标准校验（verify）并入本链——此前要手工分两步跑，
 *     dist/source 因此可能长期停在旧快照；
 *   - 分阶段计时与汇总，失败即停并指明卡在哪一步。
 *
 * 用法：
 *   node scripts/release/release.mjs                # 全链
 *   node scripts/release/release.mjs --only build,lint   # 只跑指定步骤
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const STEPS = [
  // Before anything is packed: move manifest pins forward to what is actually on the registry.
  // Only a same-major bump is applied automatically (a major jump is a decision); a pin newer
  // than the registry is kept, so a version bumped locally in this release is never pinned back.
  ['refresh-manifest-pins', '按 registry 前移清单 pin（只进不退，跨大版本只报告）', ['node', ['scripts/release/refresh-manifest-pins.mjs', '--apply']]],
  ['build', '构建全部插件产物', ['npm', ['run', 'build']]],
  ['lint', 'skill lint', ['npm', ['run', 'lint']]],
  ['validate-all', '全部插件结构校验', ['npm', ['run', 'validate-all']]],
  ['assemble', 'C 段拼装：suite 包内联成员与依赖（dist/suites/<bridge>/package）', ['npm', ['run', 'assemble']]],
  ['check-image-admission', '图像准入闸：每份 tool-host 必须接 admitToolResultImages（防裸图块毒化会话；只查源码+产物）', ['node', ['tooling/build/check-image-admission.mjs', '--shipped-only']]],
  ['release-all', '打包全部可发布插件 → dist/A|B|C（套件/独立/组件分类）', ['node', ['tooling/tools/capyclaw-plugin-release/bin/cli.mjs', 'release', '--all']]],
  ['check-selfcontained', '自包含闸：每个分发件 npm tarball 必须带齐依赖闭包（不回 registry）', ['node', ['scripts/checks/check-self-contained.mjs']]],
  ['release-index', '生成 dist/index.json', ['node', ['tooling/tools/capyclaw-plugin-release/bin/cli.mjs', 'index']]],
  ['release-source', '生成 dist/source 整源包（保留最新 1 份）', ['node', ['tooling/tools/capyclaw-plugin-release/bin/cli.mjs', 'bundle']]],
  ['verify-source', '按 plugin-source/1 校验 dist 源', ['node', ['tooling/tools/capyclaw-plugin-release/bin/cli.mjs', 'verify']]],
  ['verify-standalone', 'D 段运行闸：每个 zip 解压后可独立校验/加载/启动', ['node', ['scripts/verify/verify-standalone.mjs']]],
  ['check-outputs', '校验产物位置与新鲜度（index/整源包不早于最新 zip）', ['node', ['scripts/checks/check-output-locations.mjs']]],
  ['gen-registry', '生成 meta/capyclaw-registry.json', ['node', ['scripts/release/gen-registry.mjs']]],
  ['gen-npm-table', '生成 npm 包清单（meta/npm-table.md + README 块）', ['node', ['scripts/release/gen-npm-table.mjs']]],
]

const args = process.argv.slice(2)
const onlyIdx = args.indexOf('--only')
const only = onlyIdx >= 0 && args[onlyIdx + 1] ? args[onlyIdx + 1].split(',').map((s) => s.trim()) : null

const run = (cmd, cmdArgs) => spawnSync(cmd, cmdArgs, {
  cwd: ROOT,
  encoding: 'utf8',
  stdio: 'inherit',
  shell: process.platform === 'win32',
})

let failed = null
const results = []
for (const [id, label, [cmd, cmdArgs]] of STEPS) {
  if (only && !only.includes(id)) continue
  const started = Date.now()
  console.log(`\n${'='.repeat(60)}\n== ${id} ${label}\n${'='.repeat(60)}`)
  const r = run(cmd, cmdArgs)
  const secs = Math.round((Date.now() - started) / 1000)
  const ok = r.status === 0
  results.push({ id, ok, secs })
  console.log(`（${id} ${ok ? '通过' : '失败'}，${secs}s）`)
  if (!ok) { failed = id; break }
}

console.log(`\n${'='.repeat(60)}\n== release 汇总\n${'='.repeat(60)}`)
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.id}（${r.secs}s）`)
if (failed) {
  console.error(`\n✗ 卡在 ${failed}，后续步骤未执行`)
  process.exitCode = 1
} else {
  console.log('\n✓ 全链完成（产物未发布；发布走 dsh 内的 @capyclaw/version-sync 插件，见 docs/PUBLISHING.md）')
}
