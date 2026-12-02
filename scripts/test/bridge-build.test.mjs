/**
 * build/bridge-build.mjs 渲染层的 golden 单测。
 *
 * 为什么需要这一层：`render*` 系列是 A 段唯一的手写面——A/B/C/D 四段里
 * 所有包外壳（package.json / plugin.mjs / cordis.patch.yml / dsh-suite.json /
 * services.json）都由它们生成，产物白名单闸又禁止手改。历史上正是这里腐烂过一次：
 * 生成的 repository.directory 一直指向已删除的 extensions/bridges/…，
 * 而当时只有 `--check` 漂移闸，漂移闸只能证明「和上次生成的一致」，
 * 证明不了「生成的东西是对的」。
 *
 * 因此本文件的断言分两类：
 *   1. 语义断言：解析输出、校验结构（JSON 可解析、YAML 可解析、ABI 形状对、
 *      路径真实存在）——这类能抓住「合法但错误」的模板。
 *   2. golden 断言：对少数几个关键不变量做逐字比对——这类能抓住
 *      「不该改的地方被顺手改了」。
 *
 * 只测纯渲染函数，不测 runBridgeBuild 的副作用（那由 e2e / 产物闸覆盖）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { parse as parseYaml } from 'yaml'

import {
  MIT_LICENSE,
  MCP_RECONNECT_POLICY,
  REPO_AUTHOR,
  REPO_ROOT,
  mcpReconnectCoverageMs,
  renderEditorEntry,
  renderEditorPackage,
  renderSkillPlugin,
  renderSuiteEntry,
  renderSuiteManifest,
  renderSuitePackage,
  renderSuiteServices,
  renderWorkbenchEntry,
  renderWorkbenchHost,
  renderWorkbenchPackage,
  workspacePackageDir,
} from '../../tooling/build/bridge-build.mjs'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-build-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 生成物必须是**可解析**的 JS：把文本落到临时 .mjs 再跑 node --check。 */
function assertParsesAsModule(t, source, label) {
  const file = path.join(tempDir(t), `${label}.mjs`)
  fs.writeFileSync(file, source)
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
  assert.equal(result.status, 0, `${label} 不是合法模块:\n${result.stderr || result.stdout}`)
}

/** 一个典型的 PPT 侧 cfg（字段名与 projects/ppt/build/build-plugin.mjs 的声明一致）。 */
const SKILL_CFG = {
  ns: 'ppt',
  nsLabel: 'PPT',
  contractFile: 'ppt-contract.json',
  providerPrefix: 'dsh-ppt',
  noteSkipExpr: "String(skillName || '').startsWith('pptmaster-')",
  noteExpr: "'契约：PPTist Workbench ' + version + '。动作前先调用 ppt_capabilities。'",
}

const WORKBENCH_CFG = {
  pkgName: '@capyclaw/ppt-workbench',
  ns: 'ppt',
  nsLabel: 'PPT',
  envHome: 'PPT_BRIDGE_HOME',
  homeDefault: '.dsh-ppt-bridge',
  journalFile: 'ppt-state.json',
  workbenchDir: 'capyclaw-ppt-workbench',
  description: 'PPT 工作台运行时',
  license: 'AGPL-3.0-or-later',
  files: ['plugin.mjs', 'server/'],
  meta: { title: 'PPT 工作台运行时' },
  dependencies: {},
  workspaceDeps: [],
  mcp: { id: 'mcp-ppt', serverName: 'ppt' },
}

// ---------------------------------------------------------------------------
// renderSkillPlugin
// ---------------------------------------------------------------------------

test('renderSkillPlugin：产出 foundation ABI 形状（createPlugin 生成 name/inject/apply），且是合法模块', (t) => {
  const entry = { slug: 'api', skill: 'pptist-api', name: '@capyclaw/ppt-skill-api', dir: 'capyclaw-ppt-skill-api' }
  const src = renderSkillPlugin(entry, SKILL_CFG)

  /* 应用插件入口必须由 createPlugin 生成，不得手写 apply（FOUNDATION 第 5.5 节的闸就是扫这个） */
  assert.match(src, /import \{ createPlugin, skillProvider \} from '@capyclaw\/foundation\/abi'/)
  assert.match(src, /export const \{ name, inject, apply \} = createPlugin\(/)
  assert.doesNotMatch(src, /export function apply/, '不得手写 apply')
  assert.doesNotMatch(src, /export const inject =/, '不得手写 inject')

  /* 能力声明与 SKILL 路径由 entry/cfg 派生，不允许出现字面量包名错位 */
  assert.match(src, /requires: \['os\.skills@\^1'\]/)
  assert.ok(src.includes(`skill: './skills/pptist-api'`))
  assert.ok(src.includes(`contract: './contract/ppt-contract.json'`))
  assert.ok(src.includes(`name: '@capyclaw/ppt-skill-api'`) === false, 'provider name 走 providerPrefix，不是包名')

  assertParsesAsModule(t, src, 'skill-plugin')
})

test('renderSkillPlugin：不同 bridge 的 cfg 产出互不串味（ns 前缀与 note 表达式各自生效）', (t) => {
  const entry = { slug: 'editing', skill: 'canvasist-editing', name: '@capyclaw/canvas-skill-editing', dir: 'capyclaw-canvas-skill-editing' }
  const cfg = { ...SKILL_CFG, ns: 'canvas', contractFile: 'canvas-contract.json', providerPrefix: 'dsh-canvas', noteExpr: "'canvas 契约'" }
  const src = renderSkillPlugin(entry, cfg)

  assert.ok(src.includes(`name: 'canvas-skill-editing'`), 'createPlugin 的 name 必须是 <ns>-skill-<slug>')
  assert.ok(src.includes('./contract/canvas-contract.json'))
  /* 注意：entry.skill 本身叫 canvasist-editing（canvas 的 skill 名带 ist 后缀），
   * 所以只能断言「不得出现 ppt 的专属标识」，不能简单查 'ppt' 子串。 */
  assert.ok(!src.includes('ppt-contract.json'), 'canvas 产物不得引用 ppt 的契约文件')
  assert.ok(!src.includes('PPT_BRIDGE_HOME'), 'canvas 产物不得引用 ppt 的 home 环境变量')
  assert.ok(!src.includes("name: 'ppt-skill-"), 'canvas 产物不得出现 ppt 的插件 id')
  assertParsesAsModule(t, src, 'canvas-skill-plugin')
})

// ---------------------------------------------------------------------------
// renderWorkbenchEntry
// ---------------------------------------------------------------------------

test('renderWorkbenchEntry：foundation ABI raw@1 wrapper，业务入口不碰端口/承载方式', (t) => {
  const src = renderWorkbenchEntry({ cfg: WORKBENCH_CFG })

  /* 入口是 ABI 薄壳：准入闸扩面后必须走 foundation ABI（raw@1 逃生舱），承载方式
   * （挂宿主路由 or 独立端口）仍由基建模板 renderWorkbenchHost 决定。这里一旦出现
   * 端口、home 环境变量或 runtimeDriver，就是把装配知识又写回了业务包。 */
  assert.match(src, /import \{ createPlugin, rawPlugin \} from '@capyclaw\/foundation\/abi'/, '入口必须走 foundation ABI')
  assert.match(src, /import \{ name as hostName, apply as applyHost \} from '\.\/server\/embedded-host\.mjs'/, 'name/apply 仍取自 embedded-host')
  assert.match(src, /createPlugin\(\{/, '必须经 createPlugin 包装')
  assert.match(src, /inject: \['webServer'\]/, '额外 inject 由 raw@1 承载')
  assert.match(src, /rawPlugin\(\(\{ ctx, config \}\) => applyHost\(ctx, config\)\)/, 'raw@1 单 apply 转发宿主装配')
  assert.match(src, /\}, import\.meta\.url\)/, 'createPlugin 须带 baseUrl')
  assert.doesNotMatch(src, /runtimeDriver|os\.proc|port:|envHome|PPT_BRIDGE_HOME/)
  assertParsesAsModule(t, src, 'workbench-entry')
})

test('renderWorkbenchHost：默认挂宿主路由（webServer + mountPath），端口只是开发兜底', (t) => {
  const src = renderWorkbenchHost({ ...WORKBENCH_CFG, ns: 'ppt', mountPath: '/capyclaw/ppt' })

  assert.match(src, /export const name = 'ppt-workbench-host'/)
  assert.match(src, /export const inject = \['webServer'\]/, '依赖倒置：等宿主的路由，不等端口')
  assert.match(src, /const webServer = safeGet\(ctx, 'webServer'\)/)
  assert.match(src, /if \(webServer\) \{/, '有 webServer 时必须走 embedded 分支')
  assert.match(src, /relayOptions\.webServer = webServer/)
  assert.match(src, /relayOptions\.mountPrefix = mountPath/)
  assert.match(src, /faces\.attachToolFace\(\{/, '工具面必须交给内核装配器（唯一实现）')
  /* 工具注册细节（output { schema, render }、单工具失败隔离）住在装配器里：
     模板再写一份就是第二真源。 */
  assert.doesNotMatch(src, /tools\.register\(\{|OUTPUT_SCHEMA|schema: OUTPUT_SCHEMA/, '模板不得再自带注册循环/工具 schema')
  assert.match(src, /faces\.attachHostProbe\(\{/, '自检端点必须交给装配器')
  assert.doesNotMatch(src, /\bundefined\b/, '生成模板不得出现 undefined 字面量（assertRendered 禁止标记）')
  assertParsesAsModule(t, src, 'workbench-host')
})

test('renderWorkbenchHost：headless 分支只在声明 editorPackage 时织入（canvas/browser 字节等价）', (t) => {
  /* 不声明 editorPackage（canvas/browser 形态）：不得出现拆包 headless 逻辑，
   * 保证共享模板改动不影响其它 bridge 的产物字节。 */
  const plain = renderWorkbenchHost({ ...WORKBENCH_CFG, ns: 'canvas' })
  assert.doesNotMatch(plain, /editorAvailable/, '未拆包的 bridge 不得出现 editorAvailable')
  assert.match(plain, /void faces\.recordWorkbenchActivity\(\{/, '未拆包时台账由装配器无条件记录')
  assertParsesAsModule(t, plain, 'workbench-host-plain')

  /* 声明 editorPackage（ppt 形态）：headless 分支织入。 */
  const split = renderWorkbenchHost({ ...WORKBENCH_CFG, ns: 'ppt', editorPackage: { dir: 'capyclaw-ppt-editor', pkgName: '@capyclaw/ppt-editor' } })
  assert.match(split, /editorAvailable: relay\.editorAvailable !== false/, '__host__ 自检要报 editorAvailable')
  assert.match(split, /relay\.editorAvailable === false \? null : await loadPortal\(\)/, 'headless 时不记台账')
  assert.match(split, /未安装编辑器成员包（headless）/, 'headless 日志要有提示')
  assert.doesNotMatch(split, /\bundefined\b/)
  assertParsesAsModule(t, split, 'workbench-host-split')
})

// ---------------------------------------------------------------------------
// 已生成的套件 patch（workbench 不再单独出 patch，2026-11-08）
// ---------------------------------------------------------------------------
//
// 历史上 MCP 行归 workbench patch，两个包各声明一份同 id 行会让 dsh 的卸载守卫
// 判定 bundle-in-use（卸载不掉）。现在 MCP 行只由套件的 dsh-suite.json 声明、
// 由 suite-kit 渲染进套件 cordis.patch.yml；这里对**产物**做一次 golden 断言，
// 防止渲染层悄悄改回固定 URL 或丢掉 stdio 代理。

test('套件 cordis.patch.yml（产物）：工作台是宿主路由行，只 insert、不带 URL/端口', (t) => {
  const patchFile = path.join(
    REPO_ROOT, 'layers/l3-suites', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-suite', 'cordis.patch.yml',
  )
  if (!fs.existsSync(patchFile)) {
    t.skip('尚未构建产物（先跑 npm run build）')
    return
  }
  const yml = fs.readFileSync(patchFile, 'utf8')
  const doc = parseYaml(yml)

  assert.ok(Array.isArray(doc), 'patch 顶层必须是数组')
  /* 全仓 patch 只允许 insert（README 的硬规则：不 update/remove dsh 配置树） */
  for (const op of doc) {
    assert.deepEqual(Object.keys(op), ['insert'], `patch 操作只允许 insert，实际 ${Object.keys(op)}`)
  }

  const rows = doc.flatMap((op) => op.insert)
  const workbench = rows.find((r) => r.id === 'ppt-workbench')
  assert.ok(workbench, '必须插入 ppt-workbench 行')
  assert.equal(workbench.name, '@capyclaw/ppt-workbench')
  /* 工作台是宿主进程内的路由插件：行配置只带挂载前缀，没有 URL、没有端口、
   * 也不再经过 @deepseek-ai/dsh-mcp-client 的 stdio 代理。 */
  assert.deepEqual(workbench.config, { mountPath: '/capyclaw/ppt' })
  assert.equal(
    rows.some((r) => /dsh-mcp-client/.test(String(r.name))),
    false,
    '不再声明 mcp-client 行（工具由插件在宿主里 register 注册）',
  )
  /* skill 行逐个插入：期望值取自 src/skills 真源（2026-11 技能合并 8→2 后
   * 不再硬编码个数，避免技能增删时 golden 腐烂）。 */
  const skillsRoot = path.join(REPO_ROOT, 'layers/l3-suites', 'ppt', 'src', 'skills')
  const skillCount = fs.readdirSync(skillsRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsRoot, e.name, 'SKILL.md')))
    .length
  assert.equal(
    rows.filter((r) => /^ppt-skill-/.test(String(r.id))).length,
    skillCount,
    'skill 行仍逐个插入（每个 src/skills 技能一行）',
  )
  /* 端口/MCP 桥彻底退场：套件包里不该再有 bridge/ 载荷。 */
  assert.equal(fs.existsSync(path.join(path.dirname(patchFile), 'bridge')), false, '套件包不再带 bridge/ 载荷')

  /* 只在"配置正文"里查占位符：内联的代理源码本身含 JS 模板字符串 ${...}，
   * 那是运行时代码，不属于未替换的构建占位符。 */
  const body = yml.split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    /* 内联的代理源码是 JSON 转义后的一整行 config: {...}；里面的 ${...} 是运行时
     * JS 模板字符串，不是未替换的构建占位符。 */
    .filter((line) => !/^\s*config:\s*\{/.test(line))
    .join('\n')
  assert.doesNotMatch(body, /!!js/, 'patch 正文不得含 yaml 类型标签')
  assert.doesNotMatch(body.replaceAll('${SUITE_DIR}', ''), /\$\{/, 'patch 正文不得留未替换的占位符')
  assert.doesNotMatch(body, /url:\s*['"]?http:\/\/127\.0\.0\.1/, 'patch 正文不得出现固定 URL')
})

// ---------------------------------------------------------------------------
// renderWorkbenchPackage
// ---------------------------------------------------------------------------

test('renderWorkbenchPackage：repository.directory 指向仓内真实存在的目录（历史腐烂点回归）', () => {
  const pkgDir = path.join(REPO_ROOT, 'layers/l3-suites', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-workbench')
  const json = renderWorkbenchPackage({ cfg: WORKBENCH_CFG, pkgDir, version: '2.4.5' })
  const pkg = JSON.parse(json)

  assert.equal(pkg.name, '@capyclaw/ppt-workbench')
  assert.equal(pkg.version, '2.4.5')
  assert.equal(pkg.main, './plugin.mjs')
  assert.deepEqual(pkg.exports, { '.': './plugin.mjs', './package.json': './package.json' })
  /* 成员包只随套件分发：**不得**声明 dsh.bundle.patch（2026-11-08 的修复）。
   * 以前 workbench 与套件各声明一份同 id 的 MCP 行，dsh 的 bundle-in-use 守卫
   * 因此拒绝卸载；现在 patch 归套件，workbench 只留 member 标记。 */
  assert.equal(pkg.dsh.bundle, undefined, '成员包不得声明 bundle.patch（会与套件重复声明同一行）')
  assert.equal(pkg.dsh.member, true, 'workbench 必须标记为套件成员包')
  assert.equal(pkg.publishConfig.access, 'public', '发布闸要求 public')
  assert.equal(pkg.license, 'AGPL-3.0-or-later')

  /* 这是当年真实腐烂过的字段：曾长期指向已删除的 extensions/bridges/…。
   * 断言它 ① 是 posix 形式 ② 真实存在 ③ 不再含已废弃的 bridges 路径。 */
  assert.ok(pkg.repository.directory, 'repository.directory 必填（npm 溯源）')
  assert.ok(!pkg.repository.directory.includes('\\'), '必须是 posix 路径')
  assert.doesNotMatch(pkg.repository.directory, /extensions\/bridges/, '不得指回已删除的 extensions/bridges')
  assert.ok(
    fs.existsSync(path.join(REPO_ROOT, pkg.repository.directory)),
    `repository.directory 指向的目录必须存在: ${pkg.repository.directory}`,
  )
  assert.equal(pkg.homepage, `https://github.com/Maple496/capyclaw/tree/main/${pkg.repository.directory}#readme`)
  assert.equal(json.endsWith('\n'), true, '生成文本以换行结尾（避免 diff 噪音）')
  assert.equal(json, JSON.stringify(pkg, null, 2) + '\n', '必须是 2 空格缩进的稳定 JSON')
})

test('renderWorkbenchPackage：dependencies 按名字排序，workspaceDeps 自动取 ^<本地版本>', () => {
  const pkgDir = path.join(REPO_ROOT, 'layers/l3-suites', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-workbench')
  const json = renderWorkbenchPackage({
    cfg: {
      ...WORKBENCH_CFG,
      dependencies: { zzz: '^1.0.0', aaa: '^1.0.0' },
      workspaceDeps: ['@capyclaw/foundation'],
    },
    pkgDir,
    version: '0.0.1',
  })
  const pkg = JSON.parse(json)
  const names = Object.keys(pkg.dependencies)

  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)), '依赖必须排序（产物可比对）')
  /* 版本从工作区实际 package.json 派生，避免手写 range 与产物脱钩 */
  const foundationVersion = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'layers', 'l0-foundation', 'capyclaw-foundation', 'package.json'), 'utf8'),
  ).version
  assert.equal(pkg.dependencies['@capyclaw/foundation'], '^' + foundationVersion)
})

// ---------------------------------------------------------------------------
// renderEditorPackage / renderEditorEntry（UI 与运行时拆包：可选界面成员包）
// ---------------------------------------------------------------------------

test('renderEditorPackage：ui 成员包外壳——member 无 patch、定位模块为 main、独立 semver', (t) => {
  const pkgDir = path.join(REPO_ROOT, 'layers/l3-suites', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-editor')
  const json = renderEditorPackage({
    cfg: {
      pkgName: '@capyclaw/ppt-editor',
      description: 'PPT 编辑器静态资产',
      license: 'AGPL-3.0-or-later',
      meta: { title: 'PPT 编辑器' },
      files: ['lib/', 'index.html', 'app.js'],
      workspaceDeps: ['@capyclaw/plugin-kit'],
    },
    pkgDir,
    version: '1.2.0',
  })
  const pkg = JSON.parse(json)

  assert.equal(pkg.name, '@capyclaw/ppt-editor')
  assert.equal(pkg.version, '1.2.0', 'UI 线独立 semver：版本由 editorPackage.version 传入，不与 workbench 锁步')
  assert.equal(pkg.main, './lib/index.mjs')
  assert.deepEqual(pkg.exports, { '.': './lib/index.mjs', './package.json': './package.json' },
    'exports 必须含 ./package.json：server 侧 createRequire 解析靠它')
  assert.equal(pkg.dsh.member, true)
  assert.equal(pkg.dsh.category, 'ui')
  assert.equal(pkg.dsh.bundle, undefined, '成员包不得声明 bundle.patch（不占 cordis 行）')
  assert.equal(pkg.publishConfig.access, 'public')
  /* 发布闸 PLUGIN_KIT_REQUIRED：非 suite 包必须依赖 foundation 或 plugin-kit。 */
  const kitVersion = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'layers', 'l0-foundation', 'capyclaw-plugin-kit', 'package.json'), 'utf8'),
  ).version
  assert.equal(pkg.dependencies['@capyclaw/plugin-kit'], '^' + kitVersion)
  assert.ok(!pkg.repository.directory.includes('\\'))
  assert.equal(json, JSON.stringify(pkg, null, 2) + '\n', '必须是 2 空格缩进的稳定 JSON')
})

test('renderEditorEntry：定位模块零 import 依赖、editorDir 指向包根（合法模块）', (t) => {
  const src = renderEditorEntry({ ns: 'ppt' })
  assert.match(src, /export const name = 'ppt-editor'/)
  assert.match(src, /export const editorDir = fileURLToPath\(new URL\('\.\.\/', import\.meta\.url\)\)/,
    '资产在包根：lib/index.mjs 的上一级就是 editorDir')
  assert.doesNotMatch(src, /from '@capyclaw/, '定位模块不得引入运行时依赖（纯静态包）')
  assert.match(src, /export function apply\(\) \{\}/,
    'verify-standalone 要求 main 导出 name/apply：空 apply 满足形状闸且不占 cordis 行')
  assertParsesAsModule(t, src, 'editor-entry')
})

test('renderSuiteManifest：声明 editorPackage 时加 ui 成员（无 row），不声明时行为不变', () => {
  const manifest = {
    name: 'capyclaw-ppt-suite',
    version: '2.5.0',
    title: 'PPT 工作台套件',
    description: 'PPT 工作台套件',
    pkgName: '@capyclaw/ppt-suite',
    workbench: { pkgName: '@capyclaw/ppt-workbench', editorHost: true },
    services: ['skills'],
    components: [],
    support: [],
  }
  const suitePkgDir = path.join(REPO_ROOT, 'layers/l3-suites', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-suite')
  const baseCfg = { ns: 'ppt', workbenchDir: 'capyclaw-ppt-workbench', bridge: { editor: 'optional' } }

  const withEditor = renderSuiteManifest({
    cfg: {
      ...baseCfg,
      editorPackage: { dir: 'capyclaw-ppt-editor', pkgName: '@capyclaw/ppt-editor', version: '1.2.0' },
    },
    manifest, packageVersion: '2.4.5', contractVersion: '2.4.0', skillPackages: [], suitePkgDir,
  })
  const editor = withEditor.packages['@capyclaw/ppt-editor']
  assert.ok(editor, '声明 editorPackage 必须进清单')
  assert.equal(editor.role, 'ui')
  assert.equal(editor.version, '^1.2.0', 'UI 线独立 semver：用 editorPackage.version，不跟 workbench 锁步')
  assert.equal(editor.requires['@capyclaw/ppt-workbench'], undefined,
    '兼容判定走 capability 区间，不再要求包版本相等')
  assert.deepEqual(editor.requires.capabilities, { 'ppt.runtime': '^2.4.0' },
    'editor 只依赖运行时契约能力（ppt.runtime），区间判兼容')
  assert.deepEqual(editor.provides.capabilities, { 'ppt.editor': '2.4.0' })
  assert.equal(withEditor.rows.find((row) => row.name === '@capyclaw/ppt-editor'), undefined,
    'editor 是静态资产包，不占 cordis 行')
  assert.equal(withEditor.rows.length, 1, 'rows 仍只有工作台一行')

  /* 不声明 editorPackage 的 bridge（canvas/browser）：清单不得多出 editor 条目。 */
  const without = renderSuiteManifest({
    cfg: baseCfg, manifest, packageVersion: '2.4.5', contractVersion: '2.4.0', skillPackages: [], suitePkgDir,
  })
  assert.equal(without.packages['@capyclaw/ppt-editor'], undefined)
})

/**
 * 单向依赖守卫（双轨契约的硬约束）：运行时（workbench）永不依赖界面（editor），
 * 界面只经 capability 依赖运行时契约。这样 headless 纯 MCP 产品可单独装 workbench，
 * UI 改版不拖着运行时发版。两个方向都断言，防止将来有人把依赖接反。
 */
test('单向依赖：workbench 永不依赖 editor，editor 只经 capability 依赖运行时契约', () => {
  const manifest = {
    name: 'capyclaw-ppt-suite',
    version: '2.5.0',
    title: 'PPT 工作台套件',
    description: 'PPT 工作台套件',
    pkgName: '@capyclaw/ppt-suite',
    workbench: { pkgName: '@capyclaw/ppt-workbench', editorHost: true },
    services: ['skills'],
    components: [],
    support: [],
  }
  const suitePkgDir = path.join(REPO_ROOT, 'layers/l3-suites', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-suite')
  const m = renderSuiteManifest({
    cfg: {
      ns: 'ppt', workbenchDir: 'capyclaw-ppt-workbench', bridge: { editor: 'optional' },
      editorPackage: { dir: 'capyclaw-ppt-editor', pkgName: '@capyclaw/ppt-editor', version: '1.2.0' },
    },
    manifest, packageVersion: '2.4.5', contractVersion: '2.4.0', skillPackages: [], suitePkgDir,
  })
  const wb = m.packages['@capyclaw/ppt-workbench']
  const ed = m.packages['@capyclaw/ppt-editor']

  /* 方向一：workbench 的 requires 里不得出现 editor 包名（headless 可独立装）。 */
  assert.equal(wb.requires['@capyclaw/ppt-editor'], undefined,
    'workbench 不得依赖 editor 包——否则 headless 纯 MCP 产品装不起来')
  assert.equal(wb.requires.capabilities?.['ppt.editor'], undefined,
    'workbench 也不得经 capability 依赖 editor（界面是可选投影，不是运行时前提）')

  /* 方向二：editor 不得以包名依赖 workbench，只经 capability 区间。 */
  assert.equal(ed.requires['@capyclaw/ppt-workbench'], undefined,
    'editor 不得以包版本锁步依赖 workbench')
  assert.ok(ed.requires.capabilities?.['ppt.runtime'], 'editor 必须经运行时契约能力声明兼容')
})

// ---------------------------------------------------------------------------
// renderSuiteServices
// ---------------------------------------------------------------------------

test('renderSuiteServices：当前无独立进程，清单恒为空；工作台在宿主进程内', () => {
  const manifest = {
    workbench: { pkgName: '@capyclaw/ppt-workbench' },
    services: ['workbench'],
  }
  const json = renderSuiteServices({ manifest })
  const { services } = JSON.parse(json)

  /* 工作台是宿主插件（挂 /capyclaw/<ns>），没有端口也没有进程：
   * 一旦这里又出现 <ns>-workbench，说明有人把它改回了 sidecar 服务。 */
  assert.equal(services.find((s) => /-workbench$/.test(String(s.id))), undefined, '工作台不得再进 services.json')

  /* 2026-11-30：skills-service 退役后没有任何套件需要独立进程，清单必须为空。 */
  assert.deepEqual(services, [], 'skills-service 退役后 services.json 必须为空')

  /* 反例：仍声明已退役的 'skills' 必须炸，而不是静默产出一个起不来的进程 */
  assert.throws(
    () => renderSuiteServices({ manifest: { ...manifest, services: ['skills'] } }),
    /skills-service 已于 2026-11-30 退役/,
  )
})

// ---------------------------------------------------------------------------
// renderSuiteEntry
// ---------------------------------------------------------------------------

test('renderSuiteEntry：组合包不注册服务，name 从 scope 包里取出（合法模块）', (t) => {
  const src = renderSuiteEntry({ manifest: { pkgName: '@capyclaw/ppt-suite' } })
  assert.ok(src.includes(`export const name = 'ppt-suite'`), 'name 必须是去掉 scope 的包名')
  assert.match(src, /export function apply\(\)/)
  assert.doesNotMatch(src, /ctx\.|listen|spawn/, '组合包本体不得有副作用')
  assertParsesAsModule(t, src, 'suite-entry')
})

// ---------------------------------------------------------------------------
// renderSuiteManifest
// ---------------------------------------------------------------------------

test('renderSuiteManifest：suite 清单的 path 全部可解析，且能力/端口/检查项从 cfg 派生', () => {
  const manifest = {
    name: 'capyclaw-ppt-suite',
    version: '2.5.0',
    title: 'PPT 工作台套件',
    description: 'PPT 工作台套件',
    pkgName: '@capyclaw/ppt-suite',
    workbench: { pkgName: '@capyclaw/ppt-workbench', editorHost: true },
    services: ['skills'],
    components: ['capyclaw-service-host'],
    support: [{ name: '@capyclaw/foundation', role: 'runtime' }],
  }
  const skillPackages = [
    { slug: 'api', skill: 'pptist-api', name: '@capyclaw/ppt-skill-api', dir: 'capyclaw-ppt-skill-api', version: '2.3.0' },
  ]
  const suitePkgDir = path.join(REPO_ROOT, 'layers/l3-suites', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-suite')
  const cfg = { ns: 'ppt', workbenchDir: 'capyclaw-ppt-workbench', mcp: { id: 'mcp-ppt' } }

  const out = renderSuiteManifest({
    cfg, manifest, packageVersion: '2.4.5', contractVersion: '2.4.0', skillPackages, suitePkgDir,
  })

  /* 身份只有一份：清单不再写 name/version，从同目录 package.json 读（suite-kit 的
   * 继承规则）。写两处就会分叉——2026-11-30 之前清单写 0.1.1、包写 0.1.8。 */
  assert.equal(out.name, undefined, '清单不再自带 name（身份来源 = suite 包 package.json）')
  assert.equal(out.version, undefined, '清单不再自带 version（身份来源 = suite 包 package.json）')

  /* 底座按名字声明：components 里的底座进 base，条目由底座自己的清单展开。 */
  assert.deepEqual(out.base, ['@capyclaw/service-host'])
  assert.equal(out.packages['@capyclaw/service-host'], undefined,
    '底座不得在 packages 里手抄一份（依赖倒置：能力与版本由底座自己拥有）')
  assert.equal(out.components, undefined, 'components 字段已由 base 取代')

  const wb = out.packages['@capyclaw/ppt-workbench']
  assert.equal(wb.role, 'runtime')
  assert.equal(wb.version, '^2.4.5')
  /* 工作台在宿主进程内：不声明 services、不声明 ports，只声明工具与能力。 */
  assert.equal(wb.provides.services, undefined, '工作台不再是 sidecar 服务')
  assert.equal(wb.provides.ports, undefined, '业务不声明端口，路由由宿主给')
  assert.deepEqual(wb.provides.tools, ['ppt_*'])
  assert.deepEqual(wb.provides.capabilities, {
    'editor.bridge': '1.0.0',
    'doc.model': '1.0.0',
    'ppt.runtime': '2.4.0',
    'ppt.tools': '2.4.0',
  })
  /* editorHost:true 才声明 editor.host 能力 */
  assert.equal(wb.requires.capabilities['editor.host'], '^1.0.0')
  const noEditor = renderSuiteManifest({ cfg, manifest: { ...manifest, workbench: { ...manifest.workbench, editorHost: false } }, packageVersion: '2.4.5', contractVersion: '2.4.0', skillPackages, suitePkgDir })
  assert.equal(noEditor.packages['@capyclaw/ppt-workbench'].requires.capabilities['editor.host'], undefined)

  const skill = out.packages['@capyclaw/ppt-skill-api']
  assert.equal(skill.role, 'skills')
  assert.equal(skill.requires['@capyclaw/ppt-workbench'], '^2.4.5')
  assert.deepEqual(skill.provides.skills, ['pptist-api'])

  /* 关键：B 段产出的是**仓库相对路径**，C 段才改写成 ./node_modules/…
   * 这里断言相对路径真的指得到包，否则解压即断。 */
  for (const [name, entry] of Object.entries(out.packages)) {
    const abs = path.resolve(suitePkgDir, entry.path)
    assert.ok(fs.existsSync(path.join(abs, 'package.json')), `${name} 的 path 必须指向真实包: ${entry.path}`)
  }

  /* 检查项：工作台没有端口，套件不再声明 http/contract 检查（那些都要写死 URL）。 */
  assert.deepEqual(out.checks, [])

  /* rows：工作台一行 + 每个 skill 一行。
   * 公共基建行（foundation / service-broker / service-host …）由 @capyclaw/core 唯一声明，
   * 套件不再重复 insert——同 id 行会让 dsh 的卸载守卫判定 bundle-in-use（装了就卸不掉）。 */
  assert.equal(out.rows.length, 1 + skillPackages.length)
  for (const id of ['capyclaw-foundation', 'service-broker', 'service-host']) {
    assert.equal(out.rows.find((row) => row.id === id), undefined, `套件 patch 不得再声明基建行 ${id}`)
  }
  assert.equal(out.rows[0].id, 'ppt-workbench', '工作台行在前，skill 行在后')
  assert.equal(out.rows[0].name, '@capyclaw/ppt-workbench')
  assert.deepEqual(out.rows[0].config, { mountPath: '/capyclaw/ppt' }, '工作台行只带挂载前缀')
  assert.equal(
    out.rows.some((row) => /dsh-mcp-client/.test(String(row.name))),
    false,
    '不再声明 mcp-client 行（工具在宿主里 register 注册）',
  )
  assert.equal(out.rows[1].name, '@capyclaw/ppt-skill-api')

  /* 底座（原先的 components）只按名字声明；路径由拼装期从底座自己的清单展开，
   * 所以这里断言名字确实是登记的底座包，而不是检查相对路径。 */
  for (const baseName of out.base) {
    assert.match(baseName, /^@capyclaw\//, `base 必须是包名: ${baseName}`)
  }
})

// ---------------------------------------------------------------------------
// renderSuitePackage
// ---------------------------------------------------------------------------

test('renderSuitePackage：依赖从实际成员派生，repository.directory 可解析', () => {
  const manifest = { pkgName: '@capyclaw/ppt-suite', version: '2.5.0', description: 'PPT 工作台套件', dshSuiteKit: { suites: ['capyclaw-ppt-suite'] } }
  const suitePkgDir = path.join(REPO_ROOT, 'layers/l3-suites', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-suite')
  const json = renderSuitePackage({ manifest, cfg: { ns: 'ppt' }, suitePkgDir, dependencies: { '@capyclaw/foundation': '^0.1.4' } })
  const pkg = JSON.parse(json)

  assert.equal(pkg.name, '@capyclaw/ppt-suite', 'suite 包名保留 scope（dsh.suite 指向 dsh-suite.json）')
  assert.equal(pkg.main, './lib/index.mjs')
  assert.equal(pkg.dsh.suite, './dsh-suite.json', 'suite 包必须声明 dsh.suite 入口')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dependencies['@capyclaw/foundation'], '^0.1.4')
  assert.ok(!pkg.repository.directory.includes('\\'))
  assert.doesNotMatch(pkg.repository.directory, /extensions\/bridges/)
  assert.ok(fs.existsSync(path.join(REPO_ROOT, pkg.repository.directory)), pkg.repository.directory)
})

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

test('MIT_LICENSE 与 REPO_AUTHOR 是稳定常量（改动会让全部生成包的 LICENSE 漂移）', () => {
  assert.match(MIT_LICENSE, /^MIT License\n/)
  assert.equal(MIT_LICENSE.trimEnd().endsWith('SOFTWARE.'), true)
  assert.equal(REPO_AUTHOR.name, 'CapyClaw')
  assert.equal(REPO_AUTHOR.email, 'support@capyclaw.dev')
})

test('workspacePackageDir 能解析仓内包，未知包返回 null', () => {
  assert.equal(workspacePackageDir('@capyclaw/foundation'), path.join(REPO_ROOT, 'layers', 'l0-foundation', 'capyclaw-foundation'))
  assert.equal(workspacePackageDir('@capyclaw/definitely-not-a-package'), null)
})


// ---------------------------------------------------------------------------
// 承载方式（无端口的契约）
// ---------------------------------------------------------------------------
//
// 工作台不再是独立进程：它是宿主进程内的插件，路由挂在 ctx.webServer 的前缀下，
// 工具直接 ctx.tools.register。历史上两侧（固定端口 / stdio 代理）的死结——
// 端口被占用、服务换端口客户端还指着旧端口——在这里彻底消失。

test('renderSuiteManifest：不产生任何 mcp-client 行', () => {
  const manifest = {
    name: 'capyclaw-ppt-suite',
    version: '2.5.0',
    title: 'PPT 工作台套件',
    description: 'PPT 工作台套件',
    pkgName: '@capyclaw/ppt-suite',
    workbench: { pkgName: '@capyclaw/ppt-workbench', editorHost: true },
    services: ['skills'],
    components: ['capyclaw-service-host'],
    support: [{ name: '@capyclaw/foundation', role: 'runtime' }],
  }
  const suitePkgDir = path.join(REPO_ROOT, 'layers/l3-suites', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-suite')
  const cfg = { ns: 'ppt', workbenchDir: 'capyclaw-ppt-workbench' }
  const out = renderSuiteManifest({
    cfg, manifest, packageVersion: '2.4.5', contractVersion: '2.4.0', skillPackages: [], suitePkgDir,
  })
  assert.deepEqual(out.rows.map((row) => row.id), ['ppt-workbench'])
  assert.equal(out.rows[0].config.url, undefined, '不得写死 URL')
  assert.equal(out.rows[0].config.transport, undefined, '不得再走 stdio 代理')
})

test('制品与生成器一致：ppt 套件 patch 是宿主行，services.json 不再起工作台', () => {
  const patchFile = path.join(REPO_ROOT, 'artifacts/suites/ppt/package/cordis.patch.yml')
  const patch = parseYaml(fs.readFileSync(patchFile, 'utf8'))
  const rows = patch.flatMap((op) => op.insert)
  const workbench = rows.find((r) => r.id === 'ppt-workbench')
  assert.ok(workbench, '制品 patch 未重新生成（缺工作台行）')
  assert.deepEqual(workbench.config, { mountPath: '/capyclaw/ppt' })
  assert.equal(rows.some((r) => /dsh-mcp-client/.test(String(r.name))), false, '制品 patch 仍有 mcp 行')

  const services = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'artifacts/suites/ppt/package/services.json'), 'utf8'))
  assert.equal(services.services.some((s) => /-workbench$/.test(String(s.id))), false, '工作台不该出现在 services.json')
})