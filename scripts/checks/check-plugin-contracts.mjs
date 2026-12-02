#!/usr/bin/env node
/**
 * 跨包契约归属闸：任何一个跨插件契约（ctx 服务 / 浏览器全局 / window 事件 / HTTP 前缀）
 * 只允许有一个 owner，且必须登记在 meta/plugin-contracts.json 里。
 *
 * 为什么需要它：插件的「分工」目前只写在 docs 和注释里，代码里谁都能顺手 provide 一个
 * 服务、顺手写一个 window.__CAPYCLAW_*__、顺手派发一个 capyclaw:* 事件。等第二个写者
 * 出现时没有任何东西会响——于是同一件事有了两处真源，而"真源"只在事故里才被发现。
 *
 * 规则：
 *   - 代码里出现的契约名必须在登记表里，否则报错（新增契约 = 先登记再写代码）。
 *   - ctx 服务必须只有一个提供者，且与登记的 owner 一致。
 *   - 登记的 owner 包必须真实存在。
 *   - 登记了但代码里找不到 → 警告（多半是登记过期）。
 *
 * 只做静态扫描，不加载插件、不连 dsh。退出码 0 = 通过。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const REGISTRY = path.join(ROOT, 'meta', 'plugin-contracts.json')
const SCAN_ROOTS = ['layers', 'archive/b-suites']
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'artifacts', 'archive', 'data', 'docs', 'test', 'tests'])

const errors = []
const warnings = []
const retiredPackages = new Set()
function isRetiredPackage(name) { return retiredPackages.has(name) }

if (!fs.existsSync(REGISTRY)) {
  console.error('[check-contracts] ✗ 缺少 meta/plugin-contracts.json')
  process.exit(1)
}
let registry
try {
  registry = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'))
} catch (error) {
  console.error(`[check-contracts] ✗ 登记表不是合法 JSON：${error.message}`)
  process.exit(1)
}
for (const item of registry.retired ?? []) {
  if (item.kind === 'package') retiredPackages.add(item.name)
}

/** 包名 → 目录。同一包名出现两份实体也要报错（防止 vendoring 出第二个实现）。 */
const pkgDirs = new Map()
const dupPkgs = []
function indexPackage(dir) {
  const file = path.join(dir, 'package.json')
  if (!fs.existsSync(file)) return
  let name
  try { name = JSON.parse(fs.readFileSync(file, 'utf8')).name } catch { return }
  if (!name) return
  if (pkgDirs.has(name)) dupPkgs.push(`${name}: ${path.relative(ROOT, pkgDirs.get(name))} 与 ${path.relative(ROOT, dir)}`)
  else pkgDirs.set(name, dir)
}
function indexTree(dir) {
  indexPackage(dir)
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (['node_modules', '.git', 'dist', 'artifacts', 'archive', 'data'].includes(entry.name)) continue
    indexTree(path.join(dir, entry.name))
  }
}
for (const base of SCAN_ROOTS) {
  const dir = path.join(ROOT, base)
  if (fs.existsSync(dir)) indexTree(dir)
}
for (const dup of dupPkgs) errors.push(`同一包名有两份实体（会形成第二个实现）：${dup}`)

/** 源代码文件清单：只扫手写源码，跳过构建产物与测试。 */
const sources = []
const allPkgDirs = new Set([...pkgDirs.values()].map((dir) => path.resolve(dir)))
function walk(dir, pkg, isRoot = true) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      /* 子目录若是另一个包（如套件工程里的 workbench/、file-center/），归那个包，不重复计入本包。 */
      if (!isRoot && allPkgDirs.has(path.resolve(full))) continue
      walk(full, pkg, false)
    } else if (/\.(mjs|cjs|js)$/.test(entry.name)) {
      sources.push({ file: full, pkg })
    }
  }
}
for (const [name, dir] of pkgDirs) {
  if (SKIP_DIRS.has(path.basename(dir))) continue
  walk(dir, name)
}

const provides = new Map()   // service → Set(pkg)
const globals = new Map()    // name → Set(pkg)
const events = new Map()     // name → Set(pkg)
const filesByPkg = new Map() // pkg → string[]

const RE_PROVIDE = /\b(?:ctx\.)?provide\(\s*['"`]([A-Za-z0-9_.-]+)['"`]/g
const RE_GLOBAL = /__CAPYCLAW_[A-Z0-9_]+__/g
/* 只认真正的 window 事件：CustomEvent 构造 / dispatchEvent / addEventListener。
 * `'capyclaw:xxx'` 也用作系统提示段名字（delegation-channel 的 PROMPT_SECTION），不属于事件通道。 */
const RE_EVENT = /(?:addEventListener\(\s*|dispatchEvent\(\s*new\s+CustomEvent\(\s*|new\s+CustomEvent\(\s*)['"`](capyclaw:[a-z0-9-]+)['"`]/g

for (const { file, pkg } of sources) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { continue }
  filesByPkg.set(pkg, [...(filesByPkg.get(pkg) ?? []), text])
  for (const m of text.matchAll(RE_PROVIDE)) {
    if (!provides.has(m[1])) provides.set(m[1], new Set())
    provides.get(m[1]).add(pkg)
  }
  for (const m of text.matchAll(RE_GLOBAL)) {
    if (!globals.has(m[0])) globals.set(m[0], new Set())
    globals.get(m[0]).add(pkg)
  }
  for (const m of text.matchAll(RE_EVENT)) {
    const name = m[1]
    if (!events.has(name)) events.set(name, new Set())
    events.get(name).add(pkg)
  }
}

/** 登记表本身的自检。 */
const declared = { 'ctx-service': new Map(), 'window-global': new Map(), 'window-event': new Map(), 'http-prefix': new Map(), 'prompt-section': new Map() }
const CHANNELS = Object.keys(declared)
for (const entry of registry.contracts ?? []) {
  const kind = entry.kind
  if (!CHANNELS.includes(kind)) { errors.push(`登记表出现未知通道 kind=${kind}`); continue }
  if (declared[kind].has(entry.name)) errors.push(`登记表重复声明 ${kind} ${entry.name}`)
  declared[kind].set(entry.name, entry)
  if (!pkgDirs.has(entry.owner)) errors.push(`登记的 owner 不存在于仓库：${entry.kind} ${entry.name} → ${entry.owner}`)
  for (const co of entry.coOwners ?? []) {
    if (!pkgDirs.has(co)) errors.push(`登记的 coOwners 不存在：${entry.kind} ${entry.name} → ${co}`)
  }
}

/* ctx 服务：一个服务只许一个提供者，且必须是登记的 owner。 */
for (const [name, owners] of provides) {
  const entry = declared['ctx-service'].get(name)
  if (!entry) { errors.push(`未登记的 ctx 服务：'${name}' 由 ${[...owners].join(', ')} 提供（先登记到 meta/plugin-contracts.json）`); continue }
  if (!owners.has(entry.owner)) errors.push(`ctx 服务 '${name}' 的提供者与登记 owner 不符：登记 ${entry.owner}，实际 ${[...owners].join(', ')}`)
  for (const owner of owners) {
    if (owner !== entry.owner && !(entry.coOwners ?? []).includes(owner)) {
      errors.push(`ctx 服务 '${name}' 出现第二个提供者：${owner}（owner 应为 ${entry.owner}）`)
    }
  }
}
for (const [name, entry] of declared['ctx-service']) {
  if (!provides.has(name) && entry.status !== 'retired') warnings.push(`登记的服务 '${name}' 在源码里找不到 provide（登记过期？）`)
}

/* 浏览器全局与 window 事件：名字必须登记；未登记即报错。 */
for (const [name, users] of globals) {
  const entry = declared['window-global'].get(name)
  if (!entry) { errors.push(`未登记的浏览器全局：${name}（${[...users].join(', ')}）`); continue }
  const allowed = new Set([entry.owner, ...(entry.coOwners ?? [])])
  const strangers = [...users].filter((pkg) => !allowed.has(pkg) && entry.status !== 'retired')
  if (strangers.length && strangers.length === users.size) {
    errors.push(`全局 ${name} 登记 owner=${entry.owner}，但源码里只有 ${strangers.join(', ')} 在写，owner 从未写过`)
  }
}
for (const [name, users] of events) {
  const entry = declared['window-event'].get(name)
  if (!entry) { errors.push(`未登记的 window 事件：${name}（${[...users].join(', ')}）`); continue }
  if (entry.status === 'retired') continue
  const allowed = new Set([entry.owner, ...(entry.coOwners ?? []), ...(entry.listeners ?? [])])
  const strangers = [...users].filter((pkg) => !allowed.has(pkg) && !isRetiredPackage(pkg))
  if (strangers.length) warnings.push(`事件 ${name} 的参与者超出登记：${strangers.join(', ')}（读者可忽略此警告，写者需登记）`)
}
for (const [name, entry] of declared['window-event']) {
  if (!events.has(name) && entry.status !== 'retired') warnings.push(`登记的事件 '${name}' 在源码里找不到（登记过期？）`)
}

/* HTTP 根前缀：owner 的源码里必须真的出现这个前缀；不许两条契约共用同一前缀。 */
const prefixSeen = new Map()
for (const [name, entry] of declared['http-prefix']) {
  if (prefixSeen.has(name)) errors.push(`HTTP 前缀 ${name} 被两个 owner 声明：${prefixSeen.get(name)} 与 ${entry.owner}`)
  prefixSeen.set(name, entry.owner)
  const texts = filesByPkg.get(entry.owner) ?? []
  if (!texts.some((text) => text.includes(name))) warnings.push(`HTTP 前缀 ${name} 登记在 ${entry.owner}，但该包源码里找不到这个字面量`)
}

/* 退役包：不许再被登记为 owner（除了显式 retired 状态的契约）。 */
for (const retired of registry.retired ?? []) {
  if (retired.kind !== 'package') continue
  for (const entry of registry.contracts ?? []) {
    if (entry.owner === retired.name && entry.status !== 'retired') {
      errors.push(`已退役包 ${retired.name} 仍作为 ${entry.kind} ${entry.name} 的 owner`)
    }
  }
}

for (const warning of warnings) console.warn(`[check-contracts] ⚠ ${warning}`)
for (const error of errors) console.error(`[check-contracts] ✗ ${error}`)

const counts = CHANNELS.map((kind) => `${kind} ${declared[kind].size}`).join(' · ')
if (errors.length) {
  console.error(`[check-contracts] 失败：${errors.length} 个错误，${warnings.length} 个警告（契约归属必须唯一）`)
  process.exit(1)
}
console.log(`[check-contracts] OK：${registry.contracts.length} 条契约归属唯一（${counts}），${warnings.length} 个警告`)