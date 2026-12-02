#!/usr/bin/env node
/**
 * B 段（独立插件）源码工程的统一构建 / 校验入口。
 *
 * 只做一件事：按 archive/legacy-projects/<包名>/package.json 自己的脚本约定，
 * 依次跑每个工程的 `npm run build`（或 `--check` 时的 `npm run check`）。
 * 具体怎么把 src/ 拼成 layers/l4-shell/<包名>/ 由各工程自己的 build/build.mjs 决定。
 *
 *   node tooling/scripts/build-all.mjs            # 生成 layers/l4-shell/*
 *   node tooling/scripts/build-all.mjs --check    # 只校验成品与源码是否同步（CI 用）
 *   node tooling/scripts/build-all.mjs --only capyclaw-skin-clean
 *
 * 出分发 zip 仍由通用打包器负责（不在这里做）：
 *   npm run release-plugin -- capyclaw-skin-clean
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..')
const PROJECTS_DIR = path.join(REPO_ROOT, 'archive', 'legacy-projects')
const CHECK_ONLY = process.argv.includes('--check')
const SCRIPT = CHECK_ONLY ? 'check' : 'build'

/* 优先用当前 Node 自带的 npm-cli.js，省掉 shell 中转（Windows 上 shell:true 会触发 DEP0190）。 */
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')

function npmArgs(args) {
  return fs.existsSync(NPM_CLI)
    ? { file: process.execPath, argv: [NPM_CLI, ...args], shell: false }
    : { file: 'npm', argv: args, shell: process.platform === 'win32' }
}

const onlyIndex = process.argv.indexOf('--only')
const ONLY = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : null

function projects() {
  if (!fs.existsSync(PROJECTS_DIR)) return []
  const out = []
  for (const entry of fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = path.join(PROJECTS_DIR, entry.name)
    const manifestPath = path.join(dir, 'package.json')
    if (!fs.existsSync(manifestPath)) continue
    let manifest
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    } catch (error) {
      out.push({ dir, name: entry.name, error: `package.json 解析失败：${error.message}` })
      continue
    }
    out.push({ dir, name: entry.name, script: manifest.scripts?.[SCRIPT] })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

function run(project) {
  const label = project.name.padEnd(26)
  if (project.error) {
    console.error(`✖ ${label} ${project.error}`)
    return false
  }
  if (!project.script) {
    console.log(`· ${label} 没有 ${SCRIPT} 脚本，跳过`)
    return true
  }
  const started = Date.now()
  const { file, argv, shell } = npmArgs(['--prefix', project.dir, 'run', SCRIPT])
  const result = spawnSync(file, argv, {
    stdio: 'inherit',
    shell,
    env: process.env,
  })
  const ms = Date.now() - started
  if (result.status !== 0) {
    console.error(`✖ ${label} ${SCRIPT} 失败（exit ${result.status}，${ms}ms）`)
    return false
  }
  console.log(`✔ ${label} ${SCRIPT} 通过（${ms}ms）`)
  return true
}

const list = projects().filter((project) => !ONLY || project.name === ONLY)
if (list.length === 0) {
  console.error(ONLY ? `没有找到工程：${ONLY}` : 'archive/legacy-projects 下没有可构建的工程')
  process.exit(1)
}

console.log(`[B] ${CHECK_ONLY ? '校验成品与源码是否同步' : '构建'}：${list.length} 个工程`)
let failed = 0
for (const project of list) {
  if (!run(project)) failed += 1
}

if (failed) {
  console.error(`[B] ${failed}/${list.length} 个工程失败`)
  process.exit(1)
}
console.log(`[B] 全部通过（${list.length} 个工程）`)
