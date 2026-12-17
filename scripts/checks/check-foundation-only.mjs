#!/usr/bin/env node
/**
 * 基石层准入闸：所有 dsh 插件必须归入准入类之一。
 *
 * 扫描范围：layers、layers/l4-shell、layers/l3-suites、archive/b-suites。套件侧的宿主/技能/编辑器
 * 成员包（dsh.member）与独立 bundle/client 插件一样纳入准入——此前只扫 layers 与
 * layers/l4-shell，套件宿主长期游离在闸外（审查 H1），现已扩面。mirror/official 是 layers 的
 * 逐字节镜像，由 `npm run d:check` 校验，不在此重复统计。
 *
 * 判定：
 * - 标准应用插件（main 与 lib/ 下的源码）必须 import `@capyclaw/foundation/abi`，
 *   且不得直接访问 ctx；也不得静态 import 工作台装配实现
 *   （`suite-kit/workbench-faces|surface`、`foundation/workbench`）——装配唯一入口是
 *   `workbench@1` 适配器 / 内核端口 `ctx.os.workbench`，应用静态 import 等于重开第二条装配路径；
 * - raw@1 逃生舱必须 import foundation/abi + 使用 rawPlugin，并在 allowlist 的
 *   `raw` 段登记；允许访问 ctx；
 * - driver 层（6 个基建插件）必须 import foundation/abi 并使用 `defineDriver`，
 *   通过 ctx.provide 提供声明的服务，不得 inject os，并在 allowlist 的 `drivers` 段登记；
 * - `*-suite` 是分发清单不是插件，跳过；
 * - `grandfathered` 是「暂不适用 ABI」的登记豁免（纯 client GUI 件 / 静态资产定位包 /
 *   零依赖被控端代理等），必须带 until + reason 逐条登记，不是模糊放行；阶段推进到
 *   until 后自动变红。目标是在 P5 前清空，但当前允许如实登记。
 *
 * 阶段推进时只改 CURRENT_PHASE，所有 until 早于当前阶段的 raw/driver/豁免条目会自动变红。 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createVisibility } from '../lib/visibility.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/* 与 git 索引对齐：磁盘上被忽略、未准入的插件目录不应参与准入统计，
 * 否则本机显示 16 个插件而 CI 显示 15 个，无法判断是否全绿。 */
const visibility = createVisibility(ROOT)
const PHASES = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']
/* 阶段单一真源 = meta/architecture.json（与 check:layers 共用）；不在本脚本里再存一份。 */
function currentPhase() {
  const file = path.join(ROOT, 'meta', 'architecture.json')
  try {
    const phase = JSON.parse(fs.readFileSync(file, 'utf8')).phase
    if (PHASES.includes(phase)) return phase
  } catch { /* 下面统一报错 */ }
  throw new Error(`meta/architecture.json 缺少合法 phase（应为 ${PHASES.join('/')}）`)
}
const CURRENT_PHASE = currentPhase()
const ALLOWLIST = path.join(ROOT, 'meta', 'foundation.allowlist.json')
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'test', 'archive', 'ui', 'client', 'server', 'skills', 'contract', 'editor', 'core', 'demo', 'mirror'])
const FOUNDATION_IMPORT = /@capyclaw\/foundation\/abi/
const RAW_PLUGIN = /\brawPlugin\s*\(/
const DRIVER_DEFINE = /\bdefineDriver\s*\(/
const FORBIDDEN_INTERNAL = /@capyclaw\/foundation\/(?:lib|src|runtime|abi\/internal)/
/* 工作台面装配的唯一入口是 workbench@1 适配器（内部走 ctx.os.workbench）。
 * 标准插件静态 import 这些实现 = 在应用层重开一条装配路径；动态 import 仅允许
 * 生成模板在「内核缺席」时回退（bridge-build 的 resolveWorkbenchFaces），不在此拦。 */
const FORBIDDEN_ASSEMBLY = /(?:\bfrom\s+['"]|\brequire\(\s*['"])@capyclaw\/(?:suite-kit\/(?:workbench-faces|surface)|foundation\/workbench(?:\/surface)?)['"]/
/* 内置 foundation 副本的识别标记：命中 2 个以上即判定为 vendoring。
 * 单文件重名可能是巧合，成套出现只能是拷贝。 */
const VENDOR_MARKERS = [
  ['abi', 'kinds.mjs'],
  ['abi', 'loader.mjs'],
  ['abi', 'spec.mjs'],
  ['lib', 'kernel.mjs'],
]

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** 递归收集插件源码（只看入口附近，不扫 server/ui/skills）。 */
function collectSources(dir, depth = 0, out = []) {
  if (depth > 2) return out
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      collectSources(path.join(dir, entry.name), depth + 1, out)
    } else if (/\.(mjs|cjs|js|ts)$/.test(entry.name)) {
      out.push(path.join(dir, entry.name))
    }
  }
  return out
}

function collectPlugins() {
  const out = []
  const visit = (dir, depth = 0) => {
    if (depth > 5) return
    const manifest = path.join(dir, 'package.json')
    if (fs.existsSync(manifest)) {
      try {
        const pkg = readJson(manifest)
        if ((pkg.dsh?.bundle || pkg.dsh?.client || pkg.dsh?.member) && pkg.name) out.push({ dir, pkg })
      } catch { /* 坏清单由别的闸报 */ }
    }
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (['node_modules', '.git', 'dist', 'archive'].includes(entry.name)) continue
      const child = path.join(dir, entry.name)
      /* 未准入（未被 git 跟踪）的插件目录不参与统计 */
      if (!visibility.isVisible(child)) continue
      visit(child, depth + 1)
    }
  }
  for (const base of ['layers']) {
    const dir = path.join(ROOT, base)
    if (fs.existsSync(dir)) visit(dir)
  }
  return out
}

function main() {
  const allowlist = fs.existsSync(ALLOWLIST) ? readJson(ALLOWLIST) : { grandfathered: {}, raw: {}, drivers: {} }
  const grandfathered = allowlist.grandfathered || {}
  const rawAllowlist = allowlist.raw || {}
  const drivers = allowlist.drivers || {}
  const seen = new Set()
  const seenRaw = new Set()
  const seenDrivers = new Set()
  const errors = []
  const stats = { total: 0, migrated: 0, raw: 0, drivers: 0, grandfathered: 0, skippedSuites: 0 }

  for (const { dir, pkg } of collectPlugins()) {
    const rel = path.relative(ROOT, dir).split(path.sep).join('/')
    if (rel.endsWith('-suite') || String(pkg.name).endsWith('-suite')) {
      stats.skippedSuites++
      continue
    }
    if (pkg.name === '@capyclaw/foundation') continue
    stats.total++

    const sources = collectSources(dir)
    const sourceText = new Map(sources.map((file) => [file, fs.readFileSync(file, 'utf8')]))
    const usesFoundation = [...sourceText.values()].some((text) => FOUNDATION_IMPORT.test(text))
    const usesRaw = [...sourceText.values()].some((text) => RAW_PLUGIN.test(text))
    const usesDriver = [...sourceText.values()].some((text) => DRIVER_DEFINE.test(text))
    const forbidden = sources.filter((file) => FORBIDDEN_INTERNAL.test(sourceText.get(file)))

    if (forbidden.length) {
      errors.push(`${pkg.name}: 不许 import foundation 内部实现（${forbidden.map((f) => path.relative(ROOT, f)).join(', ')}）`)
    }

    /* 已迁移插件必须对宿主无感知：不得直接依赖 dsh。raw 逃生舱允许访问 ctx，
     * 但仍不得直接依赖 dsh 包——宿主适配必须留在 foundation 的 Host 层。 */
    if (usesFoundation) {
      const dshImports = sources.filter((file) => /(?:from\s+|import\s*\(\s*)['"]@deepseek-ai\//.test(sourceText.get(file)))
      if (dshImports.length) {
        errors.push(`${pkg.name}: 应用插件不得直接依赖 dsh（${dshImports.map((f) => path.relative(ROOT, f)).join(', ')}）`)
      }
      const dshDeps = Object.keys(pkg.dependencies || {}).filter((name) => name.startsWith('@deepseek-ai/'))
      if (dshDeps.length) {
        errors.push(`${pkg.name}: dependencies 不得包含 dsh 包（${dshDeps.join(', ')}）`)
      }
    }

    /* 禁止 vendoring：把 foundation 源码拷进插件产物会让内核失去单例语义。 */
    const vendored = VENDOR_MARKERS.filter(([sub, file]) => fs.existsSync(path.join(dir, sub, file)))
    if (vendored.length >= 2) {
      errors.push(`${pkg.name}: 疑似内置 foundation 副本（${vendored.map(([sub, file]) => `${sub}/${file}`).join(', ')}）——只能声明依赖，不能打包`)
    }

    /* 依赖必须是版本范围；file:/link: 属于源码树本地路径，分发后不可解析。 */
    const foundationDep = pkg.dependencies?.['@capyclaw/foundation']
    if (foundationDep && /^(file|link):/.test(String(foundationDep))) {
      errors.push(`${pkg.name}: @capyclaw/foundation 依赖不能是本地路径（${foundationDep}）`)
    }

    const exemption = grandfathered[pkg.name]
    const rawExemption = rawAllowlist[pkg.name]
    const driver = drivers[pkg.name]
    if (exemption) seen.add(pkg.name)

    if (driver) {
      stats.drivers++
      seenDrivers.add(pkg.name)
      if (!usesFoundation) errors.push(`${pkg.name}: driver 必须 import @capyclaw/foundation/abi`)
      if (!usesDriver) errors.push(`${pkg.name}: driver 必须使用 defineDriver({ name, service, apply })`)
      if (usesRaw) errors.push(`${pkg.name}: driver 层不能使用 raw@1`)
      const driverIndex = PHASES.indexOf(driver.until)
      if (driverIndex < 0) errors.push(`${pkg.name}: driver 的 until 不是合法阶段（${driver.until}）`)
      else if (driverIndex < PHASES.indexOf(CURRENT_PHASE)) {
        errors.push(`${pkg.name}: driver 豁免已于 ${driver.until} 到期`)
      }
      if (!driver.reason) errors.push(`${pkg.name}: driver 缺少 reason`)
      if (!driver.service) errors.push(`${pkg.name}: driver 缺少 service`)
      if (!pkg.dsh?.driver?.service) errors.push(`${pkg.name}: 缺少 dsh.driver.service 元数据`)
      else if (driver.service && pkg.dsh.driver.service !== driver.service) {
        errors.push(`${pkg.name}: dsh.driver.service=${pkg.dsh.driver.service} 与 driver 表 ${driver.service} 不一致`)
      }
      if (!pkg.dsh?.apiVersion) errors.push(`${pkg.name}: driver 必须在 dsh.apiVersion 声明服务 API 版本`)
      const mainFile = path.join(dir, pkg.main || '')
      if (!pkg.main || !fs.existsSync(mainFile)) {
        errors.push(`${pkg.name}: driver 的 main 入口不存在（${pkg.main || '未声明'}）`)
      } else {
        const mainText = fs.readFileSync(mainFile, 'utf8')
        if (!DRIVER_DEFINE.test(mainText)) errors.push(`${pkg.name}: driver 入口必须调用 defineDriver`)
        if (driver.service && !new RegExp(`ctx\\.provide\\(\\s*['"]${driver.service}['"]`).test(mainText)) {
          errors.push(`${pkg.name}: driver 入口未通过 ctx.provide('${driver.service}') 提供声明的服务`)
        }
      }
      continue
    }

    if (usesFoundation && usesRaw) {
      stats.raw++
      if (!rawExemption) {
        errors.push(`${pkg.name}: 使用 raw@1 但未在 meta/foundation.allowlist.json 的 raw 段登记（${rel}）`)
      } else {
        seenRaw.add(pkg.name)
        const rawIndex = PHASES.indexOf(rawExemption.until)
        if (rawIndex < 0) errors.push(`${pkg.name}: raw 豁免的 until 不是合法阶段（${rawExemption.until}）`)
        else if (rawIndex < PHASES.indexOf(CURRENT_PHASE)) {
          errors.push(`${pkg.name}: raw 豁免已于 ${rawExemption.until} 到期，必须迁到标准接口`)
        }
        if (!rawExemption.reason) errors.push(`${pkg.name}: raw 豁免缺少 reason`)
      }
      if (exemption) errors.push(`${pkg.name}: raw 插件不能同时出现在 grandfathered 豁免表`)
      continue
    }

    if (usesFoundation) {
      /* 兼容 shim 例外：suite-kit 自己的 src/{surface,workbench-faces}.mjs 就是
       * 「re-export 到内核实现」的过渡壳，它不是应用重开装配路径。 */
      if (pkg.name !== '@capyclaw/suite-kit') {
        const assemblyImports = sources.filter((file) => FORBIDDEN_ASSEMBLY.test(sourceText.get(file)))
        if (assemblyImports.length) {
          errors.push(`${pkg.name}: 标准插件不得静态 import 工作台装配实现（${assemblyImports.map((f) => path.relative(ROOT, f)).join(', ')}）——面装配唯一入口是 workbench@1 适配器 / ctx.os.workbench`)
        }
      }
      /* 只看宿主侧源码：`client.js` / `client/` 是浏览器 bundle，那里的 `ctx` 是
       * 前端模块装载器给的 UI 上下文，跟"绕过适配器直接抓宿主服务"是两件事。 */
      const ctxAccess = sources.filter((file) => !/^client(\.|-|\/|$)/.test(path.basename(file))
        && /\bctx\./.test(sourceText.get(file)))
      if (ctxAccess.length) {
        errors.push(`${pkg.name}: 应用插件不得直接访问 ctx（${ctxAccess.map((f) => path.relative(ROOT, f)).join(', ')}）`)
      }
      stats.migrated++
      if (exemption) errors.push(`${pkg.name}: 已迁移到 foundation，请从豁免表删除`)
      continue
    }

    if (!exemption) {
      errors.push(`${pkg.name}: 未基于 @capyclaw/foundation/abi 开发，且不在豁免表（${rel}）`)
      continue
    }
    stats.grandfathered++
    const index = PHASES.indexOf(exemption.until)
    if (index < 0) errors.push(`${pkg.name}: 豁免的 until 不是合法阶段（${exemption.until}）`)
    else if (index < PHASES.indexOf(CURRENT_PHASE)) {
      errors.push(`${pkg.name}: 豁免已于 ${exemption.until} 到期，必须迁移到 foundation`)
    }
    if (!exemption.reason) errors.push(`${pkg.name}: 豁免缺少 reason`)
  }

  for (const name of Object.keys(grandfathered)) {
    if (!seen.has(name)) errors.push(`豁免表条目 ${name} 在仓库里不存在（请清理）`)
  }
  for (const name of Object.keys(rawAllowlist)) {
    if (!seenRaw.has(name)) errors.push(`raw 豁免表条目 ${name} 在仓库里不存在（请清理）`)
  }
  for (const name of Object.keys(drivers)) {
    if (!seenDrivers.has(name)) errors.push(`driver 条目 ${name} 在仓库里不存在（请清理）`)
  }

  if (errors.length) {
    console.error(`基石层准入检查失败（${errors.length}）：`)
    for (const error of errors) console.error(`- ${error}`)
    process.exitCode = 1
    return
  }
  console.log(`基石层准入通过：${stats.total} 个插件，标准迁移 ${stats.migrated}，`
    + `raw ${stats.raw}，driver ${stats.drivers}，豁免 ${stats.grandfathered}（阶段 ${CURRENT_PHASE}），`
    + `跳过 suite ${stats.skippedSuites}`)
}

main()
