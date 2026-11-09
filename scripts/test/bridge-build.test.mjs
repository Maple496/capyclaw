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
  renderSkillPlugin,
  renderSuiteEntry,
  renderSuiteManifest,
  renderSuitePackage,
  renderSuiteServices,
  renderWorkbenchEntry,
  renderWorkbenchPackage,
  workspacePackageDir,
} from '../../A/build/bridge-build.mjs'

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
  port: 39311,
  envHome: 'PPT_BRIDGE_HOME',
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

test('renderWorkbenchEntry：端口与 home 环境变量来自 cfg，不写死在模板里', (t) => {
  const src = renderWorkbenchEntry({ cfg: WORKBENCH_CFG })

  assert.match(src, /implements: \[runtimeDriver\(\{/)
  assert.match(src, /requires: \['os\.proc@\^1'\]/)
  assert.ok(src.includes(`port: ({ config }) => Number(config?.port) || 39311`), '端口必须是 cfg 派生')
  assert.ok(src.includes('PPT_BRIDGE_HOME: config?.hostDir || process.env.PPT_BRIDGE_HOME'), 'home env 必须可被 config 覆盖')
  assert.ok(src.includes(`entry: './server/relay.mjs'`))
  assert.doesNotMatch(src, /export function apply/, '入口由 createPlugin 生成')

  /* 同一模板换端口必须真的换掉——防止端口被硬编码进别处 */
  const other = renderWorkbenchEntry({ cfg: { ...WORKBENCH_CFG, port: 39315, envHome: 'BROWSER_BRIDGE_HOME' } })
  assert.ok(other.includes('|| 39315'))
  assert.ok(!other.includes('39311'), '换 cfg 后不得残留旧端口')
  assert.ok(!other.includes('PPT_BRIDGE_HOME'))

  assertParsesAsModule(t, src, 'workbench-entry')
})

// ---------------------------------------------------------------------------
// 已生成的套件 patch（workbench 不再单独出 patch，2026-11-08）
// ---------------------------------------------------------------------------
//
// 历史上 MCP 行归 workbench patch，两个包各声明一份同 id 行会让 dsh 的卸载守卫
// 判定 bundle-in-use（卸载不掉）。现在 MCP 行只由套件的 dsh-suite.json 声明、
// 由 suite-kit 渲染进套件 cordis.patch.yml；这里对**产物**做一次 golden 断言，
// 防止渲染层悄悄改回固定 URL 或丢掉 stdio 代理。

test('套件 cordis.patch.yml（产物）：MCP 行用 stdio 代理，不写死端口，只 insert', (t) => {
  const patchFile = path.join(
    REPO_ROOT, 'A/projects', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-suite', 'cordis.patch.yml',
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
  const mcp = rows.find((r) => r.id === 'mcp-ppt')
  assert.ok(mcp, '必须插入 mcp-ppt 行')
  assert.equal(mcp.name, '@deepseek-ai/dsh-mcp-client')
  /* 端口动态分配 → 不能再把 URL 写死在 patch 里：改用 stdio 代理，
   * 由代理在运行时从注册表解析真实端口。 */
  assert.equal(mcp.config.transport, 'stdio')
  assert.equal(mcp.config.url, undefined, '不得再写死 URL（端口是动态的）')
  assert.equal(mcp.config.command, 'node')
  assert.equal(mcp.config.args[0], '-e')
  assert.match(mcp.config.args[1], /services\.json/, '代理必须从注册表解析端口')
  assert.equal(mcp.config.args[2], 'ppt-workbench', '必须告诉代理要连哪个服务')
  assert.equal(mcp.config.failOnStartupError, false)
  assert.match(mcp.config.args[1], /pickFreePort|mcp-stdio-bridge|stdio/i, '内联的必须是冷启动代理源码')
  /* 内联的只是引导片段：代理本体在套件包里。Windows 给整条命令行只有 32767 字符，
   * 19KB 源码内联会把余量烧穿，所以这里钉住"内联必须小、载荷必须随包走"。 */
  assert.ok(
    mcp.config.args[1].length < 6000,
    `内联引导应远小于代理本体（占命令行），实际 ${mcp.config.args[1].length} 字符`,
  )
  assert.match(mcp.config.args[1], /mcp-stdio-bridge\.mjs/, '引导必须指向套件包里的代理文件')
  const bridgePayload = path.join(path.dirname(patchFile), 'bridge', 'mcp-stdio-bridge.mjs')
  assert.ok(fs.existsSync(bridgePayload), '套件包必须带 bridge/mcp-stdio-bridge.mjs')
  assert.match(fs.readFileSync(bridgePayload, 'utf8'), /services\.json/, '代理本体要能从清单解析服务')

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
  assert.doesNotMatch(body, /url:\s*['"]?http:\/\/127\.0\.0\.1/, 'patch 正文不得再出现固定 URL')
})

// ---------------------------------------------------------------------------
// renderWorkbenchPackage
// ---------------------------------------------------------------------------

test('renderWorkbenchPackage：repository.directory 指向仓内真实存在的目录（历史腐烂点回归）', () => {
  const pkgDir = path.join(REPO_ROOT, 'A/projects', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-workbench')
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
  const pkgDir = path.join(REPO_ROOT, 'A/projects', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-workbench')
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
    fs.readFileSync(path.join(REPO_ROOT, 'C/packages', 'capyclaw-foundation', 'package.json'), 'utf8'),
  ).version
  assert.equal(pkg.dependencies['@capyclaw/foundation'], '^' + foundationVersion)
})

// ---------------------------------------------------------------------------
// renderSuiteServices
// ---------------------------------------------------------------------------

test('renderSuiteServices：只对 PPT 起 skills-service；cmd 按 npm 语义寻址包内 node_modules', () => {
  const manifest = {
    workbench: { pkgName: '@capyclaw/ppt-workbench' },
    services: ['skills'],
  }
  const json = renderSuiteServices({ cfg: { ns: 'ppt', port: 39311 }, manifest })
  const { services } = JSON.parse(json)

  const workbench = services.find((s) => s.id === 'ppt-workbench')
  assert.ok(workbench)
  assert.equal(workbench.cmd[1], '${PACKAGE_DIR}/node_modules/@capyclaw/ppt-workbench/server/relay.mjs')
  assert.equal(workbench.ports.main, 'auto', '端口必须动态分配（固定端口会被别的软件占用）')
  assert.equal(workbench.healthPath, '/healthz')
  assert.equal(workbench.keepAlive, true)

  const skills = services.find((s) => s.id === 'dsh-skills')
  assert.ok(skills, 'manifest.services 含 skills 时必须起技能服务')
  assert.equal(skills.ports.main, 39321)

  /* 反例：不含 skills 的 bridge（canvas/browser）不得凭空多起一个进程 */
  const without = JSON.parse(renderSuiteServices({ cfg: { ns: 'canvas', port: 39312 }, manifest: { ...manifest, services: [] } }))
  assert.equal(without.services.length, 1)
  assert.equal(without.services[0].id, 'canvas-workbench')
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
  const suitePkgDir = path.join(REPO_ROOT, 'A/projects', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-suite')
  const cfg = { ns: 'ppt', port: 39311, workbenchDir: 'capyclaw-ppt-workbench', mcp: { id: 'mcp-ppt' } }

  const out = renderSuiteManifest({
    cfg, manifest, packageVersion: '2.4.5', contractVersion: '2.4.0', skillPackages, suitePkgDir,
  })

  assert.equal(out.name, 'capyclaw-ppt-suite')
  assert.equal(out.version, '2.5.0')

  const wb = out.packages['@capyclaw/ppt-workbench']
  assert.equal(wb.role, 'runtime')
  assert.equal(wb.version, '^2.4.5')
  assert.deepEqual(wb.provides.ports, [39311])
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

  /* 检查项：healthz + contract，major 从 contractVersion 派生 */
  assert.equal(out.checks[0].type, 'http')
  assert.equal(out.checks[0].expectBody.ok, true)
  assert.equal(out.checks[1].tool, 'ppt_capabilities')
  assert.equal(out.checks[1].major, 2, 'contract major 必须从 contractVersion 取首个数字')

  /* rows：mcp + 每个 skill 一行。
   * 公共基建行（foundation / service-broker / service-host …）由 @capyclaw/core 唯一声明，
   * 套件不再重复 insert——同 id 行会让 dsh 的卸载守卫判定 bundle-in-use（装了就卸不掉）。 */
  assert.equal(out.rows.length, 1 + skillPackages.length)
  for (const id of ['capyclaw-foundation', 'service-broker', 'service-host']) {
    assert.equal(out.rows.find((row) => row.id === id), undefined, `套件 patch 不得再声明基建行 ${id}`)
  }
  const mcpRow = out.rows.find((row) => row.id === 'mcp-ppt')
  assert.ok(mcpRow, 'suite rows 必须插入 mcp-client')
  assert.equal(mcpRow.config.transport, 'stdio')
  assert.equal(mcpRow.config.args[2], 'ppt-workbench')
  assert.equal(out.rows[0].id, 'mcp-ppt', 'mcp 行在前，skill 行在后')
  assert.equal(out.rows[1].name, '@capyclaw/ppt-skill-api')

  /* 组件路径同样必须是可解析的相对路径 */
  for (const component of out.components) {
    const abs = path.resolve(suitePkgDir, component)
    assert.ok(fs.existsSync(path.join(abs, 'package.json')), `components 必须指向真实包: ${component}`)
  }
})

// ---------------------------------------------------------------------------
// renderSuitePackage
// ---------------------------------------------------------------------------

test('renderSuitePackage：依赖从实际成员派生，repository.directory 可解析', () => {
  const manifest = { pkgName: '@capyclaw/ppt-suite', version: '2.5.0', description: 'PPT 工作台套件', dshSuiteKit: { suites: ['capyclaw-ppt-suite'] } }
  const suitePkgDir = path.join(REPO_ROOT, 'A/projects', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-suite')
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
  assert.equal(workspacePackageDir('@capyclaw/foundation'), path.join(REPO_ROOT, 'C/packages', 'capyclaw-foundation'))
  assert.equal(workspacePackageDir('@capyclaw/definitely-not-a-package'), null)
})


// ---------------------------------------------------------------------------
// MCP 接入方式（动态端口的契约）
// ---------------------------------------------------------------------------
//
// 固定端口的两个死结：被别的软件占用就起不来；服务换端口后客户端还指着旧端口。
// 因此 MCP 接入改为 stdio 代理：代理在运行时从注册表解析真实端口。

test('renderSuiteManifest：mcp 行同样是 stdio 代理', () => {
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
  const suitePkgDir = path.join(REPO_ROOT, 'A/projects', 'ppt', 'artifacts', 'plugin', 'capyclaw-ppt-suite')
  const cfg = { ns: 'ppt', port: 39311, workbenchDir: 'capyclaw-ppt-workbench', mcp: { id: 'mcp-ppt' } }
  const out = renderSuiteManifest({
    cfg, manifest, packageVersion: '2.4.5', contractVersion: '2.4.0', skillPackages: [], suitePkgDir,
  })
  const row = out.rows.find((r) => r.id === 'mcp-ppt')
  assert.ok(row, 'suite 清单必须包含 mcp 行')
  assert.equal(row.config.transport, 'stdio')
  assert.equal(row.config.url, undefined)
  assert.equal(row.config.args[2], 'ppt-workbench')
})

test('制品与生成器一致：ppt 套件 patch 用 stdio、services.json 端口是 auto', () => {
  const patchFile = path.join(REPO_ROOT, 'A/artifacts/suites/ppt/package/cordis.patch.yml')
  const patch = parseYaml(fs.readFileSync(patchFile, 'utf8'))
  const mcp = patch.flatMap((op) => op.insert).find((r) => r.id === 'mcp-ppt')
  assert.equal(mcp.config.transport, 'stdio', '制品 patch 未重新生成')

  const services = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'A/artifacts/suites/ppt/package/services.json'), 'utf8'))
  const workbench = services.services.find((s) => s.id === 'ppt-workbench')
  assert.equal(workbench.ports.main, 'auto', '端口必须动态分配')
})