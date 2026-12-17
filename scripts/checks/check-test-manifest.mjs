#!/usr/bin/env node
/**
 * test:all 清单一致性闸（2026-12-03 新增）。
 *
 * 背景：`npm run test:all` 是 CI 唯一跑全部包测试的地方，但它是手写长串；
 * 新增包/改名后漏加不会报错，测试就静默不跑。2026-12-03 评审发现
 * capyclaw / delegation-channel / portal-hud-host / session-keeper 四个包
 * 带测试却从未进 CI——其中 session-keeper 的规则契约测试已因 b7c389d
 * 删除 session-port 而 ENOENT 两天，无人发现。
 *
 * 判据：
 *   1. 展开根 `test:all` 里的 `npm run <script>` 引用（不执行，只做文本展开）；
 *   2. 每个 `layers/**` 下带 `scripts.test` 的包，其目录必须以
 *      `--prefix <dir> test` 出现在展开结果里；
 *   3. 套件级包允许纯委派 `npm --prefix <子目录> test`，但被委派目录同样必须被覆盖。
 *
 * 不做的事：不判断测试是否真的充分，只保证「有测试的包会被跑到」。
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const root = path.resolve(import.meta.dirname, '../..')
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const scripts = manifest.scripts || {}

function expand(source, depth = 0) {
  if (depth > 5) throw new Error('test:all 的 npm run 引用层级过深（疑似环）')
  return String(source || '').replace(/npm run ([a-z0-9:_-]+)/gi, (whole, name) => {
    const next = scripts[name]
    return next ? ` ${expand(next, depth + 1)} ` : whole
  })
}

const expanded = expand(scripts['test:all'])

function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    const pkgPath = path.join(full, 'package.json')
    let pkg = null
    try { pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) } catch {}
    if (pkg?.scripts?.test) out.push({ dir: full, script: String(pkg.scripts.test) })
    walk(full, out)
  }
}

const packages = []
walk(path.join(root, 'layers'), packages)

const rel = (dir) => path.relative(root, dir).split(path.sep).join('/')
const covered = (dir) => expanded.includes(`--prefix ${rel(dir)} test`)

const missing = []
const delegated = []
for (const pkg of packages) {
  if (covered(pkg.dir)) continue
  const delegation = pkg.script.match(/^npm --prefix ([^\s]+) test$/)
  if (delegation) {
    const target = path.resolve(pkg.dir, delegation[1])
    if (covered(target)) { delegated.push(pkg); continue }
  }
  missing.push(pkg)
}

/* scripts/test/*.test.mjs 同样必须在 test:all（或其引用的子脚本）里被点名；
 * 以前这些文件漏跑不会报错（runtime-drift 就这样长期不在链上）。 */
const scriptTestsDir = path.join(root, 'scripts', 'test')
const scriptTestFiles = readdirSync(scriptTestsDir)
  .filter((name) => /\.test\.(?:mjs|cjs)$/.test(name))
const missingScriptTests = scriptTestFiles
  .filter((name) => !expanded.includes(`scripts/test/${name}`))

if (missing.length || missingScriptTests.length) {
  if (missing.length) {
    console.error('test:all 漏跑以下带测试的包：')
    for (const pkg of missing) console.error(`  - ${rel(pkg.dir)}  (${pkg.script})`)
    console.error('\n把它们按 `npm --prefix <dir> test` 加进根 package.json 的 test:all。')
  }
  if (missingScriptTests.length) {
    console.error('test:all 漏跑以下 scripts/test 测试文件：')
    for (const name of missingScriptTests) console.error(`  - scripts/test/${name}`)
    console.error('\n把它们加进 test:scripts / test:stability / test:build 之一。')
  }
  process.exit(1)
}

console.log(`test:all covers all ${packages.length} layer packages with tests `
  + `(${delegated.length} suite-level delegations) and ${scriptTestFiles.length} scripts/test files.`)
