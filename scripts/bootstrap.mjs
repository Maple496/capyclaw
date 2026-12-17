#!/usr/bin/env node
/**
 * 开发环境一键重建：clone 后只需 `npm run bootstrap`（或 node scripts/bootstrap.mjs）。
 *
 *   1. node 版本闸（engines >=20；.nvmrc 记录推荐版本）
 *   2. npm install（workspace 链接 + package-lock 精确还原）
 *   3. playwright chromium（L6 真浏览器层的隐性依赖，浏览器二进制不进 node_modules）
 *   4. 快速冒烟（test:scripts，秒级；--full 跑 test:all）
 *
 * 幂等：重复执行无副作用。细节见 docs/DEVENV.md。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const FULL = args.includes('--full')
const SKIP_SMOKE = args.includes('--skip-smoke')
const MIN_NODE = 20

const say = (s) => console.log(`\n== ${s}`)
const ok = (s) => console.log(`✓ ${s}`)
const bad = (s) => { console.error(`✗ ${s}`); process.exit(1) }

function run(cmd, cmdArgs, opts = {}) {
  return spawnSync(cmd, cmdArgs, {
    cwd: ROOT, encoding: 'utf8', stdio: 'inherit',
    shell: process.platform === 'win32', ...opts,
  })
}

/* 1. node 版本闸 */
say(`node 版本（要求 >=${MIN_NODE}）`)
const [major] = process.versions.node.split('.').map(Number)
if (major < MIN_NODE) {
  bad(`当前 node ${process.versions.node} < ${MIN_NODE}。用 nvm：nvm install && nvm use（.nvmrc=${fs.readFileSync(path.join(ROOT, '.nvmrc'), 'utf8').trim()}）`)
}
ok(`node ${process.versions.node}`)

/* 2. 依赖还原 */
say('npm install（workspace 链接，按 package-lock 精确还原）')
if (run('npm', ['install', '--no-audit', '--no-fund']).status !== 0) bad('npm install 失败')
ok('依赖就绪')

/* 3. playwright 浏览器（L6 隐性依赖） */
say('playwright chromium（L6 真浏览器层）')
const pw = run('npx', ['playwright', 'install', 'chromium'])
if (pw.status !== 0) {
  if (process.platform !== 'win32') {
    console.log('! Linux 缺系统库时执行：sudo npx playwright install-deps chromium')
  }
  bad('playwright install chromium 失败')
}
ok('chromium 就绪')

/* 4. 冒烟 */
if (!SKIP_SMOKE) {
  say(FULL ? '全量测试（test:all）' : '快速冒烟（test:scripts；--full 跑 test:all）')
  if (run('npm', ['run', FULL ? 'test:all' : 'test:scripts']).status !== 0) bad('冒烟失败')
  ok('工作区可用')
}

console.log(`\n环境就绪。常用命令：
  npm run assemble:framework   拼装框架产物到 artifacts/framework/package
  npm run check                结构/契约/隐私/组件版本全套门禁
  npm run test:all             全部包单测 + 稳定性用例
  npm run release:framework    框架发版干跑（--publish --confirm 才真发）`)
