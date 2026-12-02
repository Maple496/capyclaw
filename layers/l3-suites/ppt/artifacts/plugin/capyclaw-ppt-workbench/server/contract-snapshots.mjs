/**
 * 契约快照校验：workbench 与同目录 skill/editor 包的 contract/ppt-contract.json
 * major 不一致时，MCP 工具调用被拒绝（ppt_capabilities 除外，便于诊断）。
 *
 * 开发态（plugin/）和发布态（components/）里成员包都是 workbench 的兄弟目录，
 * 因此无需配置文件；只装 workbench 时 checked=0，不拦截。
 * skill 包的磁盘目录名是 capyclaw-ppt-skill-*（dev 树）；npm 安装态 workbench 的
 * 父目录就是 node_modules/@capyclaw 作用域目录，成员包以 ppt-skill-… 或 ppt-editor
 * 直接兄弟的形式出现——两种形态都扫。
 * editor 包是可选界面成员：缺席不拦截；装了就必须与 workbench 契约 major 锁步。
 */
import fs from 'node:fs'
import path from 'node:path'

/* dev 树磁盘名前缀；npm 平铺/嵌套形态去掉 capyclaw- 前缀。 */
const SNAPSHOT_PREFIXES = ['capyclaw-ppt-skill-', 'capyclaw-ppt-editor']
const SCOPE_DIR = '@capyclaw'
const scopedPrefix = (p) => (p.startsWith('capyclaw-') ? p.slice('capyclaw-'.length) : p)

function majorOf(version) {
  return String(version || '').split('.')[0]
}

export function inspectContractSnapshots(packageDir, contractVersion, { prefixes = SNAPSHOT_PREFIXES } = {}) {
  const expectedMajor = majorOf(contractVersion)
  const report = { expected: contractVersion || '', checked: 0, ok: true, mismatched: [] }
  const parent = path.dirname(packageDir)
  const scoped = prefixes.map(scopedPrefix)

  /* 候选目录：dev 树 capyclaw-ppt-skill-… 与 capyclaw-ppt-editor（磁盘名）；npm 扁平
   * 安装 ppt-skill-… 与 ppt-editor（父目录即 @capyclaw 作用域）；嵌套 @capyclaw/ 下同名。 */
  const candidates = []
  let entries
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true })
  } catch {
    return report
  }
  const inScope = path.basename(parent) === SCOPE_DIR
  for (const entry of entries) {
    if (prefixes.some((p) => entry.name.startsWith(p))) {
      candidates.push({ name: entry.name, dir: path.join(parent, entry.name) })
    } else if (inScope && scoped.some((p) => entry.name.startsWith(p))) {
      candidates.push({ name: entry.name, dir: path.join(parent, entry.name) })
    } else if (entry.name === SCOPE_DIR) {
      let scopedEntries
      try {
        scopedEntries = fs.readdirSync(path.join(parent, entry.name), { withFileTypes: true })
      } catch { continue }
      for (const s of scopedEntries) {
        if (scoped.some((p) => s.name.startsWith(p))) {
          candidates.push({ name: `${SCOPE_DIR}/${s.name}`, dir: path.join(parent, entry.name, s.name) })
        }
      }
    }
  }

  for (const { name, dir } of candidates) {
    try {
      /* junction/软链接也要跟随；Dirent.isDirectory() 对链接为 false。 */
      if (!fs.statSync(dir).isDirectory()) continue
    } catch {
      continue
    }

    report.checked++
    const file = path.join(dir, 'contract', 'ppt-contract.json')
    let snapshot = null
    try {
      snapshot = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      report.mismatched.push({ package: name, expected: contractVersion, actual: null })
      continue
    }
    const actualMajor = majorOf(snapshot.contractVersion)
    if (actualMajor !== expectedMajor) {
      report.mismatched.push({ package: name, expected: contractVersion, actual: snapshot.contractVersion || null })
    }
  }

  report.ok = report.mismatched.length === 0
  return report
}

export function describeMismatch(report) {
  return report.mismatched
    .map((item) => `${item.package}(snapshot=${item.actual || 'missing'}, runtime=${item.expected})`)
    .join('；')
}
