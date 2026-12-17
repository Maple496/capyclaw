#!/usr/bin/env node
/**
 * 图像准入一致性闸（2026-11-22 会话中毒根因的防复发闸）。
 *
 * 背景：rsp_screen 等工具回 {type:'image',data,mimeType} 裸块，若 tool-host 的
 * registerWithDsh 没接 admitToolResultImages，裸块会原样落进会话历史；之后每次
 * LLM 请求序列化都读 block.attachment.attachmentId 抛 TypeError，被 deepseek 适配器
 * 包成 TRANSPORT（qwen 报 UNKNOWN）——一张坏图永久毒化整个会话。
 * 修复在 @capyclaw/tool-host 0.3.0（src/admit-images.mjs + execute 接线）。
 * 但 suite 是自包含包，每个 suite 内嵌一份 tool-host，版本可漂移；本闸保证
 * 「任何一份会被构建/分发/加载的 tool-host 副本都必须带准入修复」，否则发布失败。
 *
 * 检查对象（每份副本）：
 *   1. src/admit-images.mjs 存在且功能可用（裸图→attachment ref；无服务→降级 text）
 *   2. src/index.mjs import 并在 execute 里调用 admitToolResultImages
 *   3. 运行入口链完整：main=lib/host.mjs 必须薄壳转发 src/index.mjs
 *
 * 扫描范围：源码 layers、框架拼装产物 artifacts/framework、mirror/official 运行 drop、
 * profile 已安装副本（含 suite 内嵌，junction 按 realpath 去重）。
 *
 * 用法：
 *   node tooling/build/check-image-admission.mjs            # 人类可读
 *   node tooling/build/check-image-admission.mjs --json     # 机器可读
 *   DSH_PROFILE=/path/to/profile node tooling/build/check-image-admission.mjs
 * 退出码：任一副本未接线/功能损坏 → 1。
 */
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const JSON_OUT = process.argv.includes('--json')
/* --shipped-only：只查会被分发的副本（源码+构建产物），不查本机已安装/运行 drop。
 * 发布流水线用此模式——本机装的旧版不该挡住新产物发布；check 链用全量模式。 */
const SHIPPED_ONLY = process.argv.includes('--shipped-only')

/** DSH_PROFILE 通常是「名字」（如 desktop）；也接受绝对路径。 */
function resolveProfile() {
  const raw = process.env.DSH_PROFILE
  if (raw && /[\\/]/.test(raw)) return raw
  const name = raw || 'desktop'
  return join(homedir(), '.dsh', 'profiles', name)
}
const PROFILE = resolveProfile()

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

/** 收集所有 tool-host 副本：显式根 + profile 内 @capyclaw 递归（含 suite 内嵌）。 */
function collectCopies() {
  const found = []
  const push = (dir, origin) => { if (existsSync(join(dir, 'package.json'))) found.push({ dir, origin }) }

  push(join(ROOT, 'layers', 'l1-drivers', 'capyclaw-tool-host'), 'source')
  /* 唯一发布产物：框架包内嵌的 tool-host 副本。缺它 = 还没拼装，必须红（否则发布出去的
   * 那份没有闸在看）。 */
  const frameworkToolHost = join(ROOT, 'artifacts', 'framework', 'package', 'node_modules', '@capyclaw', 'tool-host')
  if (existsSync(frameworkToolHost)) push(frameworkToolHost, 'artifact:framework')
  else found.push({ dir: frameworkToolHost, origin: 'artifact:framework-missing', missing: true })
  const suitesDir = join(ROOT, 'artifacts', 'suites')
  if (existsSync(suitesDir)) {
    for (const suite of readdirSync(suitesDir)) {
      push(join(suitesDir, suite, 'package', 'node_modules', '@capyclaw', 'tool-host'), `artifact:${suite}`)
    }
  }

  /* profile：顶层 @capyclaw/tool-host + 每个包内嵌 node_modules/@capyclaw/tool-host（递归）。 */
  const walkCapyclaw = (dir, origin) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const p = join(dir, entry.name)
      if (entry.name === 'tool-host') push(p, origin)
      else walkCapyclaw(join(p, 'node_modules', '@capyclaw'), `${origin}/${entry.name}`)
    }
  }
  if (!SHIPPED_ONLY) walkCapyclaw(join(PROFILE, 'node_modules', '@capyclaw'), 'profile')

  /* junction/软链去重：同一 realpath 只查一次（顶层 junction 常指向 mirror/official）。 */
  const seen = new Map()
  for (const c of found) {
    let real = c.dir
    try { real = realpathSync(c.dir) } catch { /* 不可解析就按原路径 */ }
    if (!seen.has(real)) seen.set(real, { ...c, real })
    else seen.get(real).origin += `+${c.origin}`
  }
  return [...seen.values()]
}

/** 静态接线检查：import + execute 调用 + 入口薄壳链。 */
function staticChecks(copy) {
  const problems = []
  const admitFile = join(copy.dir, 'src', 'admit-images.mjs')
  const indexFile = join(copy.dir, 'src', 'index.mjs')
  if (!existsSync(admitFile)) problems.push('缺 src/admit-images.mjs')
  if (!existsSync(indexFile)) {
    problems.push('缺 src/index.mjs')
  } else {
    const src = readFileSync(indexFile, 'utf8')
    if (!/import\s*\{[^}]*admitToolResultImages[^}]*\}\s*from\s*['"]\.\/admit-images\.mjs['"]/.test(src)) {
      problems.push('src/index.mjs 未 import admitToolResultImages')
    }
    if (!src.includes('admitToolResultImages(')) problems.push('src/index.mjs 未调用 admitToolResultImages（execute 未接线）')
  }
  /* 运行入口链：main=lib/host.mjs 必须转发 src/index.mjs，否则运行时走的不是被检查的 src。 */
  try {
    const pkg = readJson(join(copy.dir, 'package.json'))
    const main = pkg.main || './lib/host.mjs'
    const mainFile = join(copy.dir, main)
    if (existsSync(mainFile)) {
      const mainSrc = readFileSync(mainFile, 'utf8')
      if (!/src\/index\.mjs/.test(mainSrc) && !mainSrc.includes('admitToolResultImages(')) {
        problems.push(`入口 ${main} 既未转发 src/index.mjs 也未自带准入——运行时可能绕过修复`)
      }
    }
  } catch (e) { problems.push(`package.json 读取失败: ${e.message}`) }
  return problems
}

/** 功能检查：真实 import 该副本的 admit-images.mjs，跑裸图准入与无服务降级。 */
async function functionalCheck(copy) {
  const admitFile = join(copy.dir, 'src', 'admit-images.mjs')
  if (!existsSync(admitFile)) return ['功能检查跳过：admit-images.mjs 不存在']
  try {
    const mod = await import(pathToFileURL(admitFile).href)
    if (typeof mod.admitToolResultImages !== 'function') return ['admit-images.mjs 未导出 admitToolResultImages']
    const raw = [{ type: 'image', data: Buffer.from('gate-check-jpeg').toString('base64'), mimeType: 'image/jpeg' }]
    const store = { saveImage: async (input) => ({ attachmentId: 'sha256:gate', mediaType: input.mediaType, bytes: input.data.length, width: 1, height: 1 }) }
    const admitted = await mod.admitToolResultImages(raw, store, { name: 'gate' })
    if (!(admitted[0]?.type === 'image' && admitted[0]?.attachment?.attachmentId && admitted[0].data === undefined)) {
      return ['功能异常：裸图块未被转成 attachment ref']
    }
    const degraded = await mod.admitToolResultImages(raw, null, { name: 'gate' })
    if (degraded.some((b) => b.type === 'image' && !b.attachment)) return ['功能异常：无附件服务时仍留下裸图块（会毒化会话）']
    if (!degraded.some((b) => b.type === 'text' && /image omitted/.test(b.text))) return ['功能异常：无附件服务时未降级为 text 提示']
    return []
  } catch (e) {
    return [`功能检查抛错（模块损坏/依赖缺失）: ${e.message}`]
  }
}

const report = { profile: PROFILE, copies: [], drift: false }
for (const copy of collectCopies()) {
  if (copy.missing) {
    report.drift = true
    report.copies.push({ dir: copy.dir, origin: copy.origin, version: null, ok: false, problems: ['未找到框架拼装产物的 tool-host —— 先运行 npm run assemble:framework'] })
    continue
  }
  let version = null
  try { version = readJson(join(copy.dir, 'package.json')).version } catch { /* 下面会报 */ }
  const problems = [...staticChecks(copy), ...(await functionalCheck(copy))]
  if (problems.length) report.drift = true
  report.copies.push({ dir: copy.dir, origin: copy.origin, version, ok: problems.length === 0, problems })
}

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`图像准入一致性闸（profile: ${PROFILE}）`)
  for (const c of report.copies) {
    console.log(`\n[${c.ok ? 'OK  ' : 'FAIL'}] ${c.origin}  v${c.version || '?'}`)
    console.log(`   ${c.dir}`)
    for (const p of c.problems) console.log(`   ✗ ${p}`)
  }
  const bad = report.copies.filter((c) => !c.ok).length
  console.log(`\n${report.drift ? '✗ 存在未接线/损坏副本' : '✓ 全部副本已接图像准入'}：${report.copies.length} 份副本，${bad} 份不合格`)
  if (report.drift) console.log('  修复：确认 profile 的 @capyclaw/tool-host 已 link 到仓库源码（≥0.3.0 含图像准入与引用计数修复），再重装/重组装套件。')
}
process.exit(report.drift ? 1 : 0)
