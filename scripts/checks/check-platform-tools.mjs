#!/usr/bin/env node
/**
 * 平台工具闸：把「平台能力是保留命名空间」从约定变成可执行检查。
 *
 * 单一真源：`layers/l0-foundation/capyclaw-foundation/abi/platform-tools.mjs`
 *   - 每个平台工具登记 name / owner / purpose / substrate
 *   - 两个保留命名空间：file_*（@capyclaw/file-center）、capyclaw_*（@capyclaw/capyclaw）
 *
 * 规则：
 *   1. 保留命名空间里出现的工具名必须已登记；未登记即失败（防止抢注）。
 *   2. 登记过的工具必须在源码里有且只有一处注册；0 处 = 注册点丢了，多处 = 劫持/重复。
 *   3. 注册点必须落在 owner 包目录内（名字与 owner 绑定）。
 *   4. substrate:true 的工具必须由 tool-host 从 PLATFORM_SUBSTRATE_NAMES 派生，
 *      不得在 mode-gate.mjs 里再写一份字面量（单一真源，防第二份清单）。
 *
 * 判定范围：`layers/**` 的运行期源码（测试、fixtures、构建脚本、技能资源不参与）。
 *
 * 用法：node scripts/checks/check-platform-tools.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const REGISTRY_REL = 'layers/l0-foundation/capyclaw-foundation/abi/platform-tools.mjs'
const MODE_GATE_REL = 'layers/l1-drivers/capyclaw-tool-host/src/mode-gate.mjs'

/** owner 包 → 源码目录（注册点只能落在这里）。 */
const OWNER_DIRS = new Map([
  ['@capyclaw/file-center', 'layers/l3-suites/capyclaw/file-center'],
  ['@capyclaw/capyclaw', 'layers/l4-shell/capyclaw'],
])

const SCAN_ROOTS = ['layers']
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'artifacts', 'mirror', 'archive', '.cache', 'coverage',
  'test', 'tests', '__tests__', 'fixtures', 'build', 'scripts', 'editor', 'ui', 'public', 'assets',
])
const SOURCE_EXT = /\.(?:mjs|cjs|js|mts|ts|jsx|tsx)$/
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/
/** 只认运行期工具注册的字面量形状：`name: 'file_put'`。 */
const REGISTRATION = /\bname\s*:\s*['"]([A-Za-z0-9_]+)['"]/g

function toPosix(value) {
  return String(value).split(path.sep).join('/')
}

function walk(dir, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walk(abs, out)
    } else if (entry.isFile() && SOURCE_EXT.test(entry.name) && !TEST_FILE.test(entry.name)) {
      out.push(abs)
    }
  }
  return out
}

/** 收集所有 `name: '<tool>'` 字面量（注释里的示例不算注册点，登记表自身也不算）。 */
function collectRegistrations(files) {
  /** @type {Map<string, Array<{file: string, line: number}>>} */
  const hits = new Map()
  for (const file of files) {
    const rel = toPosix(path.relative(ROOT, file))
    if (rel === REGISTRY_REL) continue
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (!text.includes('name')) continue
    // 块注释里的示例不是注册点；保留换行以维持行号。
    const clean = text.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    for (const match of clean.matchAll(REGISTRATION)) {
      const name = match[1]
      const line = clean.slice(0, match.index).split('\n').length
      if (!hits.has(name)) hits.set(name, [])
      hits.get(name).push({ file: rel, line })
    }
  }
  return hits
}

function fail(errors, message) {
  errors.push(message)
}

export async function checkPlatformTools(root = ROOT) {
  /** @type {string[]} */
  const errors = []
  const registryAbs = path.join(root, REGISTRY_REL)
  if (!fs.existsSync(registryAbs)) {
    return { ok: false, errors: [`缺少平台工具登记表：${REGISTRY_REL}`], summary: null }
  }
  const registry = await import(pathToFileURL(registryAbs).href)
  const tools = Array.isArray(registry.PLATFORM_TOOLS) ? registry.PLATFORM_TOOLS : []
  const toolNames = Array.isArray(registry.PLATFORM_TOOL_NAMES) ? registry.PLATFORM_TOOL_NAMES : []
  const substrateNames = Array.isArray(registry.PLATFORM_SUBSTRATE_NAMES) ? registry.PLATFORM_SUBSTRATE_NAMES : []
  const prefixes = Array.isArray(registry.PLATFORM_TOOL_PREFIXES) ? registry.PLATFORM_TOOL_PREFIXES : []

  if (tools.length === 0) fail(errors, `${REGISTRY_REL} 的 PLATFORM_TOOLS 为空`)
  if (tools.length !== toolNames.length) fail(errors, 'PLATFORM_TOOL_NAMES 与 PLATFORM_TOOLS 数量不一致')
  if (new Set(toolNames).size !== toolNames.length) fail(errors, 'PLATFORM_TOOL_NAMES 有重复项')

  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || !tool.name) {
      fail(errors, `平台工具条目缺 name：${JSON.stringify(tool)}`)
      continue
    }
    if (!OWNER_DIRS.has(tool.owner)) fail(errors, `平台工具 ${tool.name} 的 owner 未知：${tool.owner}`)
    if (!tool.purpose) fail(errors, `平台工具 ${tool.name} 缺 purpose`)
    if (prefixes.length > 0 && !prefixes.some((prefix) => tool.name.startsWith(prefix))) {
      fail(errors, `平台工具 ${tool.name} 不在保留命名空间内（${prefixes.join(' / ')}）`)
    }
  }

  const files = SCAN_ROOTS.flatMap((dir) => walk(path.join(root, dir)))
  const hits = collectRegistrations(files)

  // 规则 1：保留命名空间里未登记的名字。
  for (const [name, sites] of hits) {
    if (!prefixes.some((prefix) => name.startsWith(prefix))) continue
    if (toolNames.includes(name)) continue
    for (const site of sites) {
      fail(errors, `未登记的平台工具名 ${name}（${site.file}:${site.line}）：保留命名空间必须登记在 ${REGISTRY_REL}`)
    }
  }

  // 规则 2 + 3：登记项必须恰好一处注册，且落在 owner 目录。
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string') continue
    const sites = hits.get(tool.name) || []
    if (sites.length === 0) {
      fail(errors, `平台工具 ${tool.name} 已登记但源码中没有注册点（owner: ${tool.owner}）`)
      continue
    }
    if (sites.length > 1) {
      fail(errors, `平台工具 ${tool.name} 有 ${sites.length} 处注册（只允许 owner 内一处）：${sites.map((site) => `${site.file}:${site.line}`).join('、')}`)
    }
    const ownerDir = OWNER_DIRS.get(tool.owner)
    if (!ownerDir) continue
    for (const site of sites) {
      if (!site.file.startsWith(`${ownerDir}/`)) {
        fail(errors, `平台工具 ${tool.name} 注册在 ${site.file}，但 owner 是 ${tool.owner}（${ownerDir}/）`)
      }
    }
  }

  // 规则 4：substrate 必须由 tool-host 派生，不得复写字面量。
  const modeGateAbs = path.join(root, MODE_GATE_REL)
  if (!fs.existsSync(modeGateAbs)) {
    fail(errors, `缺少 tool-host 的 mode-gate：${MODE_GATE_REL}`)
  } else {
    const gateSource = fs.readFileSync(modeGateAbs, 'utf8')
    if (!gateSource.includes('...PLATFORM_SUBSTRATE_NAMES')) {
      fail(errors, `${MODE_GATE_REL} 未从 PLATFORM_SUBSTRATE_NAMES 派生地基清单`)
    }
    for (const name of substrateNames) {
      if (new RegExp(`['"]${name}['"]`).test(gateSource)) {
        fail(errors, `${MODE_GATE_REL} 仍复写平台工具字面量 ${name}（应从 PLATFORM_SUBSTRATE_NAMES 派生）`)
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      tools: tools.length,
      substrate: substrateNames.length,
      registrations: [...hits.keys()].filter((name) => toolNames.includes(name)).length,
      sources: files.length,
    },
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const result = await checkPlatformTools()
  if (result.ok) {
    const { tools, substrate, registrations } = result.summary
    console.log(`✓ 平台工具闸通过：${tools} 个工具（地基 ${substrate}）、${registrations} 处注册`)
  } else {
    console.error(`✗ 平台工具闸失败（${result.errors.length} 项）：`)
    for (const error of result.errors) console.error(`  - ${error}`)
    process.exit(1)
  }
}