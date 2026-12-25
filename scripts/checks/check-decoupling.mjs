#!/usr/bin/env node
/**
 * 仓界闸（decoupling）：框架仓只装框架，绝不重新长出对 app 套件仓的隐式依赖。
 *
 * 背景：app 套件已迁到独立仓，但「框架顺手去兄弟目录找 app 清单」「锁文件/忽略规则
 * 残留套件时代条目」这类漂移不会自己报错。本闸把边界变成可执行断言：
 *
 *   1. 框架代码/配置（layers、scripts、tooling、meta 与根配置）不得出现 app 套件仓的
 *      目录名（`capyclaw-app-suites`）；依赖方向只允许 套件仓 → 框架产物，禁止反向。
 *      也不得残留套件时代的目录路径（layers/l3-suites、artifacts/suites、archive/b-suites）：
 *      框架构建/检查代码只认框架自己的 layers 与 artifacts/framework。
 *   2. 本仓不得出现 app 专属材料：layers/l3-suites、artifacts/suites、capyclaw.app.json。
 *   3. .gitignore / .gitattributes 不得再为 l3-suites 留位置（避免套件时代残余回流）。
 *
 * 说明：docs/、README、AGENTS.md 可以讲述「app 套件在独立仓」这条事实（文档需要说清边界）；
 * 测试目录里的夹具可以用兄弟目录名做「不隐式发现」的反例，因此都不在本闸的引用扫描范围内。
 * 跨仓契约的动态验证不在本闸：用 `npm run verify:consumer -- --app-repo <dir>`。
 *
 * 用法：node scripts/checks/check-decoupling.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(HERE, '..', '..')

/* 不写成明文常量：本文件自己在 scripts/ 下，会被扫描。 */
const APP_SUITE_REPO = ['capyclaw', 'app', 'suites'].join('-')
const LEGACY_APP_PATHS = ['layers/l3-suites', 'artifacts/suites', 'archive/b-suites', 'archive/legacy-projects']
const FORBIDDEN_DIRS = ['layers/l3-suites', 'artifacts/suites']
const SCAN_DIRS = ['layers', 'scripts', 'tooling', 'meta']
const TEXT_EXT = new Set(['.mjs', '.cjs', '.js', '.mts', '.cts', '.ts', '.jsx', '.tsx', '.json', '.yml', '.yaml', '.sh', '.ps1', '.html', '.css'])
const SKIP_DIRS = new Set(['node_modules', '.git', 'artifacts', 'dist', 'coverage', '.cache'])
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'fixtures'])
const ROOT_CONFIG_FILES = ['.gitignore', '.gitattributes']

function toPosix(value) {
  return value.split(path.sep).join('/')
}

function lineOf(text, index) {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

/**
 * 仓界审计（纯函数，可单测）。返回 { errors, stats }；errors 为空即通过。
 * @param {string} root 待审计的仓库根
 */
export function auditDecoupling(root = ROOT) {
  const errors = []
  const stats = { scannedFiles: 0, codeDirs: 0, manifests: 0 }

  /* 规则 1：框架代码/配置里不得出现 app 套件仓目录名。 */
  function scanText(file) {
    const rel = toPosix(path.relative(root, file))
    const base = path.basename(file)
    if (base === 'check-decoupling.mjs') return
    const ext = path.extname(base).toLowerCase()
    if (!TEXT_EXT.has(ext)) return
    stats.scannedFiles++
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch { return }
    const at = text.indexOf(APP_SUITE_REPO)
    if (at >= 0) {
      const preview = text.slice(Math.max(0, at - 40), at + APP_SUITE_REPO.length + 40).replace(/\s+/g, ' ')
      errors.push(`${rel}:${lineOf(text, at)} 引用了 app 套件仓目录名「${APP_SUITE_REPO}」（框架不得反向依赖套件仓；上下文：…${preview}…）`)
    }
    for (const legacy of LEGACY_APP_PATHS) {
      const pos = text.indexOf(legacy)
      if (pos >= 0) {
        errors.push(`${rel}:${lineOf(text, pos)} 残留套件时代路径「${legacy}」：框架代码只认框架自己的 layers 与 artifacts/framework`)
      }
    }
  }

  function walk(dir, { skipTests = false } = {}) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        if (skipTests && TEST_DIRS.has(entry.name)) continue
        walk(path.join(dir, entry.name), { skipTests })
        continue
      }
      if (entry.isFile() && entry.name === 'capyclaw.app.json') {
        stats.manifests++
        errors.push(`${toPosix(path.relative(root, path.join(dir, entry.name)))} 是 app 专属清单（capyclaw.app.json）：app 材料不得进框架仓`)
        continue
      }
      const isTestFile = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/.test(entry.name)
      if (skipTests && isTestFile) continue
      scanText(path.join(dir, entry.name))
    }
  }

  for (const dir of SCAN_DIRS) {
    const abs = path.join(root, dir)
    if (!fs.existsSync(abs)) continue
    stats.codeDirs++
    walk(abs, { skipTests: true })
  }

  /* 根 package.json：脚本/依赖/workspaces 不得把套件仓写回命令或依赖。description 只是说明文字，不在此列。 */
  const manifestPath = path.join(root, 'package.json')
  if (fs.existsSync(manifestPath)) {
    stats.scannedFiles++
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      const exposed = {
        scripts: manifest.scripts || {},
        dependencies: manifest.dependencies || {},
        devDependencies: manifest.devDependencies || {},
        optionalDependencies: manifest.optionalDependencies || {},
        peerDependencies: manifest.peerDependencies || {},
        workspaces: manifest.workspaces || [],
      }
      const packed = JSON.stringify(exposed)
      if (packed.includes(APP_SUITE_REPO)) {
        errors.push(`package.json 的 scripts/依赖/workspaces 引用了 app 套件仓目录名「${APP_SUITE_REPO}」：根配置不得把套件仓写进框架命令或依赖`)
      }
    } catch (error) {
      errors.push(`package.json 不是合法 JSON：${error.message}`)
    }
  }

  /* 根忽略/属性配置：不得再为 l3-suites 留位置（套件时代残余）。 */
  for (const name of ROOT_CONFIG_FILES) {
    const file = path.join(root, name)
    if (!fs.existsSync(file)) continue
    stats.scannedFiles++
    const text = fs.readFileSync(file, 'utf8')
    for (const needle of [APP_SUITE_REPO, 'l3-suites']) {
      const at = text.indexOf(needle)
      if (at >= 0) errors.push(`${name}:${lineOf(text, at)} 仍含套件时代路径片段「${needle}」：框架仓不保留 app 套件目录的忽略/生成规则`)
    }
  }

  /* 规则 2：框架仓不得出现套件目录/套件产物。 */
  for (const rel of FORBIDDEN_DIRS) {
    if (fs.existsSync(path.join(root, rel))) {
      errors.push(`${rel} 存在：app 套件源码/产物不属于框架仓（应在独立套件仓构建）`)
    }
  }

  return { errors, stats }
}

export function main(root = ROOT) {
  const { errors, stats } = auditDecoupling(root)
  if (errors.length) {
    console.error(`仓界闸失败（${errors.length} 条）：`)
    for (const error of errors) console.error(`- ${error}`)
    process.exitCode = 1
    return { ok: false, errors, stats }
  }
  console.log(`仓界闸通过：扫描 ${stats.scannedFiles} 个源码/配置文件（${stats.codeDirs} 个代码目录），`
    + `零跨仓引用；无 app 清单/${stats.manifests}、无 l3-suites 目录与套件产物`)
  return { ok: true, errors, stats }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) main()
