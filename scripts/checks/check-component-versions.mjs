/**
 * 嵌套公共组件版本一致性闸。
 *
 * 背景（conductor BAIL 事故）：各套件/插件把 @capyclaw 公共组件以「内嵌拷贝」方式
 * 携带，Cordis 单例由先 provide 的那份决定。一旦某个消费方携带了旧拷贝（如 browser
 * 拼装产物里的 tool-host 0.1.4，而源已是 0.2.0），运行期单例就可能缺方法
 * （discoverCapabilities），消费者 apply() 硬 BAIL、整套件静默失活。组合期的静态
 * manifest 匹配查不出这种「声明满足、活实例缺方法」的漂移。
 *
 * 本闸在仓库层面堵两类漂移：
 *   1) 拼装产物 vendored 版本 ≠ layers 源版本 —— 拼装拉到了旧/错拷贝（或拼装落后）。
 *   2) 源声明的依赖范围无法被当前源版本满足 —— 例如 tool-host 源 0.2.0 却声明 ^0.1.0，
 *      解析时必然落到一份旧拷贝。
 *
 * 只读校验，不改文件。任一不一致 → exit 1。
 *   node scripts/checks/check-component-versions.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { satisfies } from '../../layers/l0-foundation/capyclaw-foundation/abi/version.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) } catch { return null }
}

/** layers 里所有单一真源公共组件：name → { version, dir }。 */
function sourceComponents() {
  const map = new Map()
  const base = path.join(REPO_ROOT, 'layers')
  if (!fs.existsSync(base)) return map
  for (const layer of fs.readdirSync(base)) {
    const layerDir = path.join(base, layer)
    if (!fs.statSync(layerDir).isDirectory()) continue
    for (const entry of fs.readdirSync(layerDir)) {
      const pkg = readJson(path.join(layerDir, entry, 'package.json'))
      if (pkg?.name?.startsWith('@capyclaw/') && pkg.version) {
        map.set(pkg.name, { version: pkg.version, dir: path.join(layerDir, entry) })
      }
    }
  }
  return map
}

/** 校验 1：每个拼装产物里 vendored 的公共组件版本必须等于源版本。 */
function checkVendored(sources) {
  const problems = []
  /* 框架产物是唯一会发布到 npm 的拼装产物；它内嵌的 @capyclaw/* 闭包必须逐个对齐源版本。
   * 不复用旧的 artifacts/suites 路径——套件源码已迁到独立仓，这里只认框架产物。 */
  const frameworkNm = path.join(REPO_ROOT, 'artifacts/framework/package/node_modules/@capyclaw')
  if (!fs.existsSync(frameworkNm)) {
    problems.push('[artifact] 未找到框架拼装产物 artifacts/framework/package/node_modules/@capyclaw —— 先运行 npm run assemble:framework')
  } else {
    for (const entry of fs.readdirSync(frameworkNm)) {
      const name = `@capyclaw/${entry}`
      const source = sources.get(name)
      if (!source) continue
      const vendored = readJson(path.join(frameworkNm, entry, 'package.json'))
      if (!vendored?.version) continue
      if (vendored.version !== source.version) {
        problems.push(`[vendored] framework: ${name} 携带 ${vendored.version}，源是 ${source.version} —— 重新 npm run assemble:framework`)
      }
    }
  }
  /* 兼容外层仓可能存在的套件产物（本仓已无；存在就一并校验，不静默跳过）。 */
  const suitesRoot = path.join(REPO_ROOT, 'artifacts/suites')
  if (fs.existsSync(suitesRoot)) {
    for (const suite of fs.readdirSync(suitesRoot)) {
      const nm = path.join(suitesRoot, suite, 'package/node_modules/@capyclaw')
      if (!fs.existsSync(nm)) continue
      for (const entry of fs.readdirSync(nm)) {
        const name = `@capyclaw/${entry}`
        const source = sources.get(name)
        if (!source) continue // 套件成员（ppt-workbench 等）不在 layers，独立版本，跳过
        const vendored = readJson(path.join(nm, entry, 'package.json'))
        if (!vendored?.version) continue
        if (vendored.version !== source.version) {
          problems.push(`[vendored] ${suite}: ${name} 携带 ${vendored.version}，源是 ${source.version} —— 重新 npm run assemble`)
        }
      }
    }
  }
  return problems
}

/** 收集所有声明了公共组件依赖的源 package.json（B 段产物 / B 独立插件 / C 组件互依赖）。 */
function declarationFiles() {
  const files = []
  const push = (p) => { if (fs.existsSync(p)) files.push(p) }
  const globDirs = (root, sub) => {
    if (!fs.existsSync(root)) return
    for (const entry of fs.readdirSync(root)) push(path.join(root, entry, sub))
  }
  // B 段成员/套件外壳产物
  const projects = path.join(REPO_ROOT, 'layers/l3-suites')
  if (fs.existsSync(projects)) {
    for (const proj of fs.readdirSync(projects)) {
      const pluginRoot = path.join(projects, proj, 'artifacts/plugin')
      if (fs.existsSync(pluginRoot)) {
        for (const member of fs.readdirSync(pluginRoot)) push(path.join(pluginRoot, member, 'package.json'))
      }
    }
  }
  globDirs(path.join(REPO_ROOT, 'layers/l4-shell'), 'package.json')
  // archive/legacy-projects/*/src/package.json（发布源）
  const bProjects = path.join(REPO_ROOT, 'archive/legacy-projects')
  if (fs.existsSync(bProjects)) {
    for (const proj of fs.readdirSync(bProjects)) push(path.join(bProjects, proj, 'src/package.json'))
  }
  for (const layer of ['l0-foundation', 'l1-drivers', 'l2-libraries']) {
    globDirs(path.join(REPO_ROOT, 'layers', layer), 'package.json')
  }
  /* 根 package.json 也声明了 @capyclaw/framework 依赖：范围过期同样会解析到旧拷贝。 */
  push(path.join(REPO_ROOT, 'package.json'))
  return files
}

/** 校验 2：源声明的依赖范围必须能被当前源版本满足。 */
function checkDeclarations(sources) {
  const problems = []
  for (const file of declarationFiles()) {
    const pkg = readJson(file)
    if (!pkg) continue
    const deps = { ...(pkg.dependencies || {}), ...(pkg.peerDependencies || {}) }
    for (const [name, range] of Object.entries(deps)) {
      const source = sources.get(name)
      if (!source) continue
      if (typeof range !== 'string') continue
      if (range.startsWith('workspace:') || range.startsWith('file:') || range.startsWith('link:')) continue
      if (!satisfies(source.version, range)) {
        const rel = path.relative(REPO_ROOT, file).split('\\').join('/')
        problems.push(`[decl] ${rel}: ${name} 声明 "${range}" 无法被源版本 ${source.version} 满足 —— 会解析到旧拷贝，请升到 ^${source.version}`)
      }
    }
  }
  return problems
}

const sources = sourceComponents()
const problems = [...checkVendored(sources), ...checkDeclarations(sources)]
if (problems.length) {
  console.error(`✗ 公共组件版本一致性：${problems.length} 处漂移`)
  for (const p of problems) console.error('  ' + p)
  console.error('  修复：统一依赖声明到源版本 → npm run build && npm run assemble；运行态旧快照需同步内嵌拷贝。')
  process.exit(1)
} else {
  console.log(`✓ 公共组件版本一致性：${sources.size} 个源组件，拼装产物与依赖声明均与源一致`)
}
