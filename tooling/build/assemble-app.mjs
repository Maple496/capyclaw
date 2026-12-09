#!/usr/bin/env node
/**
 * C 段：全部 app 的唯一拼装入口。
 *
 * 输入：app 的套件清单（direct = 项目目录；bridge = build 产物目录）与底座（layers）。
 * 输出：<源根>/artifacts/suites/<app>/package —— 自包含套件包，成员与底座依赖
 *       都在包内 node_modules，bundledDependencies 写成完整闭包。
 *
 * 用法：
 *   node tooling/build/assemble-app.mjs --all                 # 拼装全部 app
 *   node tooling/build/assemble-app.mjs --app ppt             # 只拼装一个（可重复）
 *   node tooling/build/assemble-app.mjs --check --all         # 只校验新鲜度/自包含，不写盘
 *   node tooling/build/assemble-app.mjs --check --app rsp
 *   node tooling/build/assemble-app.mjs --list                # 列出已声明的 app（声明即注册）
 *   node tooling/build/assemble-app.mjs --out <源根>          # 默认仓库根
 *
 * 注意：`--app` 优先于 `--all`。`npm run assemble -- --app demo` 会带上脚本里的
 * `--all`，不能因此把整仓拼一遍。
 *
 * 这是唯一实现：老的 assemble-suite.mjs / assemble-direct-suite.mjs 已删除。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { APPS, appById, appProjectDir, resolveSuiteDir } from './apps.mjs'
import { REPO_ROOT } from './base.mjs'
import { assembleSuiteDir, checkSuiteDir } from './lib/app-assemble.mjs'

/** 取所有 --app 出现的值（支持 `--app a --app b` 与 `--app a,b`）。 */
function appArgs(argv) {
  const ids = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--app') continue
    const value = argv[i + 1]
    if (value && !value.startsWith('--')) {
      ids.push(...value.split(',').map((item) => item.trim()).filter(Boolean))
    }
  }
  return ids
}

function argValue(argv, flag, fallback = null) {
  const i = argv.indexOf(flag)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}

/**
 * 目标 app：显式 `--app` 永远优先于 `--all`（`npm run assemble -- --app demo`
 * 会带上脚本里的 `--all`，不能因此把整仓拼一遍）；都没写才是全部。
 */
function targetsOf(argv) {
  const ids = appArgs(argv)
  if (ids.length) return ids.map((id) => appById(id))
  return APPS
}

function checkAll({ out, apps = APPS }) {
  let failed = false
  const rows = []
  for (const app of apps) {
    const row = checkSuiteDir({
      suiteDir: resolveSuiteDir(app),
      id: app.id,
      kind: app.kind,
      out,
      projectRoot: appProjectDir(app),
    })
    rows.push(row)
    if (row.status === 'fresh') {
      console.log(`· ${app.id}: 拼装产物最新（${row.currentHash.slice(0, 12)}…）`)
    } else if (row.status === 'missing') {
      console.log(`· ${app.id}: 还没有拼装产物（跳过；发布前跑 npm run assemble）`)
    } else if (row.status === 'no-source') {
      console.log(`· ${app.id}: 套件源码缺失（先跑 npm run build）`)
    } else if (row.status === 'invalid') {
      failed = true
      console.error(`✗ ${app.id}: 拼装产物不自包含（发布后安装侧会缺件）：`)
      for (const error of row.errors) console.error(`    - ${error}`)
    } else {
      failed = true
      console.error(
        `✗ ${app.id}: 拼装产物已落后于套件源码`
        + `（${String(row.recordedHash).slice(0, 12)}… ≠ ${row.currentHash.slice(0, 12)}…）`
        + ` ——先跑 npm run assemble:${app.id}`,
      )
    }
  }
  if (failed) process.exitCode = 1
  return rows
}

function assembleAll({ out }) {
  for (const app of APPS) {
    const suiteDir = resolveSuiteDir(app)
    const projectRoot = appProjectDir(app)
    assembleSuiteDir({ suiteDir, projectRoot, id: app.id, kind: app.kind, out })
  }
}

/** 打印注册表：app 的唯一清单来自各目录的声明，这里只做投影。 */
function listApps() {
  for (const app of APPS) {
    console.log([app.id, app.kind, app.dir, app.surface, app.suite || '-'].join('\t'))
  }
}

function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--list')) {
    listApps()
    return
  }
  const out = path.resolve(argValue(argv, '--out', REPO_ROOT))
  if (argv.includes('--check')) {
    checkAll({ out, apps: targetsOf(argv) })
    return
  }
  if (appArgs(argv).length === 0) {
    assembleAll({ out })
    return
  }
  for (const app of targetsOf(argv)) {
    assembleSuiteDir({
      suiteDir: resolveSuiteDir(app),
      projectRoot: appProjectDir(app),
      id: app.id,
      kind: app.kind,
      out,
    })
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    main()
  } catch (error) {
    console.error(`✗ ${error.message}`)
    process.exit(1)
  }
}