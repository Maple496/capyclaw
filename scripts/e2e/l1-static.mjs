/**
 * L1 静态清单层（离线，秒级）：结构校验、构建产物漂移（src ↔ plugin/ 字节级
 * 等价）、套件/领域清单、组合预览、registry 与源索引对齐、
 * 全部可发布包名按名解析。
 *
 * 构建漂移项尤其重要：L3/L4 拉起的是 plugin/ 下的已提交产物，若源码改动后
 * 忘了 npm run build，e2e 会在旧产物上跑出全绿——此检查是唯一能拦住这条
 * 路径的闸。
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { ROOT, Recorder, run } from './harness.mjs'
import { BRIDGES } from '../../tooling/build/bridges.mjs'

const SUITE_KIT = path.join(ROOT, 'layers/l2-libraries/capyclaw-suite-kit/bin/dsh-suite.mjs')
const SUITES = BRIDGES.map((bridge) => [
  bridge.id,
  path.join(ROOT, 'layers/l3-suites', bridge.dir, 'artifacts', 'plugin', bridge.suite),
])

export async function runLayer() {
  const rec = new Recorder('L1 静态清单层')
  const { resolvePluginDir } = await import(pathToFileURL(path.join(ROOT, 'tooling/tools/capyclaw-plugin-release/lib/index.mjs')).href)
  /* 底座按名字声明（dsh-suite.json 的 base: [...]）由装配层展开——唯一实现是
   * tooling/build/lib/manifest-base.mjs（见 docs/APP-STANDARD.md）。套件清单组合则用
   * @capyclaw/suite-kit 的 composeSuites；两者合起来就是 `npm run assemble` 走的路径。 */
  const { expandBasePackages } = await import(pathToFileURL(path.join(ROOT, 'tooling/build/lib/manifest-base.mjs')).href)
  const { loadSuiteManifest } = await import(
    pathToFileURL(path.join(ROOT, 'layers/l2-libraries/capyclaw-suite-kit/src/manifest.mjs')).href
  )
  const { composeSuites, majorCompatible } = await import(
    pathToFileURL(path.join(ROOT, 'layers/l2-libraries/capyclaw-suite-kit/src/compose.mjs')).href
  )

  rec.section('插件结构校验')
  rec.check('validate-all（全部插件规范校验）', run('node', ['scripts/checks/validate-all-plugins.mjs']).status === 0)

  rec.section('构建产物漂移（src ↔ plugin/）')
  for (const bridge of BRIDGES) {
    const c = run('npm', ['--prefix', `layers/l3-suites/${bridge.dir}`, 'run', 'check:plugin'])
    const drift = (c.stdout + c.stderr).split(/\r?\n/).filter((l) => l.includes('不是最新') || l.includes('Error')).slice(0, 3).join(' | ')
    rec.check(`${bridge.id} bridge build --check（源码与 plugin/ 产物零漂移）`, c.status === 0, drift)
  }

  rec.section('套件清单（base 展开 + 新装配器组合）')
  for (const [name, suiteDir] of SUITES) {
    const manifestFile = path.join(suiteDir, 'dsh-suite.json')
    const v = run('node', [SUITE_KIT, 'validate', suiteDir])
    rec.check(`${name} suite:validate`, v.status === 0, v.stderr || v.stdout)
    const legal = loadSuiteManifest(suiteDir, { expand: false })
    const raw = legal.manifest
    const base = Array.isArray(raw.base) ? raw.base : []
    /* 组合会就地改写 manifest（base → packages），故用深拷贝喂给装配层。 */
    const manifest = JSON.parse(JSON.stringify(raw))
    const expanded = expandBasePackages(manifest)
    rec.check(`${name} base 声明可展开（${base.length} 个底座）`, expanded.ok, expanded.errors.join('; '))
    const composed = composeSuites([{ manifest, dir: suiteDir, file: manifestFile }])
    rec.check(`${name} 新装配器组合成功（${composed.packages.length} 个包，能力闭合）`, composed.ok,
      composed.errors.join(' | '))
    /* manifest 的 packages[].path 是相对套件目录的包路径（base 展开后含绝对路径，resolve 兼容） */
    const paths = Object.values(manifest.packages || {}).map((e) => e.path).filter(Boolean)
    const broken = paths.filter((rel) => !fs.existsSync(path.resolve(suiteDir, rel)))
    rec.check(`${name} manifest 包路径全部可解析（${paths.length} 个）`, broken.length === 0, broken.join(', '))
    const rows = (composed.rows || []).filter((r) => !r.disabled && r.name?.startsWith('@capyclaw/'))
    const brokenRows = rows.filter((r) => { try { resolvePluginDir(r.name); return false } catch { return true } })
    rec.check(`${name} compose 本仓 row 按名可解析（${rows.length} 个）`, brokenRows.length === 0,
      brokenRows.map((r) => r.name).join(', '))
  }

  rec.section('领域包（canvas domain：组件套件组合 + 运行时能力可满足）')
  /* 旧 dsh-domain 的 resolve/registry 只认 `components` 旧清单；套件清单改成
   * `base: [...]` 后它们读不到底座 providers（2026-11-30 底座重构的遗留双轨）。
   * 这里改为按等价语义校验：组件套件可组合、domain.runtime.requires 的能力由
   * 组件套件（含底座）提供。装配唯一实现仍是 tooling/build + suite-kit composeSuites。 */
  const domainDir = path.join(ROOT, 'layers/l3-suites/canvas/domains/canvas')
  const domain = JSON.parse(fs.readFileSync(path.join(domainDir, 'dsh-domain.json'), 'utf8'))
  const domainValidate = run('node', [path.join(ROOT, 'layers/l2-libraries/capyclaw-suite-kit/bin/dsh-domain.mjs'), 'validate', domainDir])
  rec.check('dsh-domain validate canvas', domainValidate.status === 0, domainValidate.stderr)
  const components = (domain.components || []).map((component) => path.resolve(domainDir, component))
  const missingComponents = components.filter((dir) => !fs.existsSync(path.join(dir, 'dsh-suite.json')))
  rec.check(`canvas domain 组件套件存在（${components.length} 个）`, missingComponents.length === 0, missingComponents.join(', '))
  const provided = new Map()
  for (const dir of components) {
    const file = path.join(dir, 'dsh-suite.json')
    const manifest = JSON.parse(JSON.stringify(loadSuiteManifest(dir, { expand: false }).manifest))
    if (!expandBasePackages(manifest).ok) continue
    for (const cap of composeSuites([{ manifest, dir, file }]).capabilities || []) provided.set(cap.capability, cap.version)
  }
  const required = domain.runtime?.requires?.capabilities || []
  const unsatisfied = required.filter((spec) => {
    const [capability, range = '*'] = String(spec).split('@')
    const version = provided.get(capability)
    return !version || !majorCompatible(version, range)
  })
  rec.check(`canvas domain 运行时能力由组件套件提供（${required.length} 个）`, unsatisfied.length === 0, unsatisfied.join(', '))

  rec.section('包契约与漂移')
  const exportsCheck = run('node', ['scripts/checks/check-package-exports.mjs'])
  rec.check('package exports/bin 目标全部存在', exportsCheck.status === 0, exportsCheck.stderr || exportsCheck.stdout)
  rec.check('plugin-kit 测试（服务启动/健康契约）', run('npm', ['--prefix', 'layers/l0-foundation/capyclaw-plugin-kit', 'test']).status === 0)
  rec.check('check-suite-drift（公共插件元数据 × ppt/canvas/browser suite）', run('node', ['tooling/build/check-suite-drift.mjs']).status === 0)
  const checkReg = run('node', ['scripts/release/gen-registry.mjs', '--check'])
  rec.check('check-registry（registry 与仓库一致）', checkReg.status === 0, checkReg.stderr)

  const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'meta', 'capyclaw-registry.json'), 'utf8'))
  const indexPath = path.join(ROOT, 'index.json')
  if (fs.existsSync(indexPath)) {
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
    /* index.json（仓库根）覆盖全部可发布包；每个条目还要落在自己的类别目录（artifacts/dist、artifacts/publish、artifacts/publish-c）。 */
    const { distributionSurface } = await import(pathToFileURL(path.join(ROOT, 'tooling/tools/capyclaw-plugin-release/lib/surface.mjs')).href)
    const { CLASS_DEFS } = await import(pathToFileURL(path.join(ROOT, 'tooling/tools/capyclaw-plugin-release/lib/classes.mjs')).href)
    const surface = distributionSurface({ root: ROOT })
    const clsByName = new Map(surface.plugins.map((p) => [p.name, p.cls]))
    /* index.json 的 file 相对仓库根，类别目录由 CLASS_DEFS[cls].dir（如 artifacts/publish-c）决定。 */
    const dirPrefix = (cls) => `${String(CLASS_DEFS[cls]?.dir || '')}/`
    const idxNames = new Set(index.plugins.map((p) => p.name))
    const missingInIndex = [...clsByName.keys()].filter((n) => !idxNames.has(n))
    rec.check(`index.json 覆盖全部可发布包（${clsByName.size} 个，缺 ${missingInIndex.length}）`,
      missingInIndex.length === 0, missingInIndex.join(', ') + '（若刚构建过 dist 不应缺失；否则先跑 npm run release）')
    const misplaced = index.plugins
      .filter((p) => clsByName.has(p.name) && !String(p.file).startsWith(dirPrefix(clsByName.get(p.name))))
      .map((p) => `${p.name}@${p.version}→${p.file}`)
    rec.check('index.json 条目落在对应类别目录（artifacts/dist、artifacts/publish、artifacts/publish-c）', misplaced.length === 0, misplaced.slice(0, 5).join(', '))
  } else {
    rec.skip('index.json 对齐', 'index.json 不存在（先跑 npm run release）')
  }

  rec.section('按名解析（Part A 回归）')
  let resolved = 0
  const failed = []
  for (const p of registry.plugins) {
    try { resolvePluginDir(p.name); resolved++ } catch { failed.push(p.name) }
  }
  rec.check(`${registry.plugins.length} 个包名 resolvePluginDir 全命中`, failed.length === 0, failed.join(', '))

  return rec.summary()
}
