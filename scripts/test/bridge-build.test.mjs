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
  resolveControlMode,
  runBridgeBuild,
  trimLogTail,
  workspacePackageDir,
} from '../../tooling/build/bridge-build.mjs'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-build-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 生成物必须是**可解析**的 JS：把文本落到临时 .mjs 再跑 node --check。
 *  子进程不带管道（stdio: 'ignore'）：带管道的子进程在受限沙箱里会 EPERM，
 *  退出码为 null 与「语法错误」的非 0 区分不开，所以 null 单独报。 */
function assertParsesAsModule(t, source, label) {
  const file = path.join(tempDir(t), `${label}.mjs`)
  fs.writeFileSync(file, source)
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'ignore' })
  assert.notEqual(result.status, null, `${label}：node --check 没跑起来（${result.error || '无退出码'}）`)
  assert.equal(result.status, 0, `${label} 不是合法模块（node --check 退出码 ${result.status}）`)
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

/* ── controlMode（2026-12-08）─────────────────────────────────────────────────
 * 事故：桥入口模板把 controlMode 默认成 app 名（canvas/ppt），描述符注册表只认 interface|browser，
 * 54 条能力描述符在宿主上整批被拒且只 warn。模板现在：词表取自 foundation abi/control-mode.mjs，
 * 缺省 'interface'，显式写了词表外的值在构建期就抛；setup 返回值不再重复 controlMode。 */
test('resolveControlMode：缺省 interface，显式值必须在词表内，词表外构建期抛错', () => {
  assert.equal(resolveControlMode('workbench'), 'interface')
  assert.equal(resolveControlMode({ mode: 'workbench' }), 'interface')
  assert.equal(resolveControlMode({ mode: 'workbench', controlMode: 'browser' }), 'browser')
  assert.throws(
    () => resolveControlMode({ mode: 'workbench', controlMode: 'canvas' }, { ns: 'canvas' }),
    (error) => /canvas 的 workbenchAbi\.controlMode 非法/.test(error.message)
      && /只能是 interface \| browser，收到 'canvas'/.test(error.message) && /build-plugin\.mjs/.test(error.message),
  )
})

test('renderWorkbenchEntry（workbench@1）：controlMode 只声明一处且是合法字面量；宿主模板不再重复', (t) => {
  const cfg = { ...WORKBENCH_CFG, ns: 'canvas', mountPath: '/capyclaw/canvas', workbenchAbi: 'workbench' }
  const doc = renderWorkbenchEntry({ cfg })
  assert.match(doc, /import \{ createPlugin, workbench \} from '@capyclaw\/foundation\/abi'/)
  assert.match(doc, /controlMode: 'interface'/, '文档类工作台缺省 interface（不再是 app 名）')
  assert.equal(doc.match(/\bcontrolMode:/g)?.length, 1, '入口只声明一处')
  assert.doesNotMatch(doc, /controlMode: 'canvas'/, '不得再出现 app 名当控制面')
  assertParsesAsModule(t, doc, 'workbench-entry-interface')

  const web = renderWorkbenchEntry({ cfg: { ...cfg, ns: 'browser', mountPath: '/capyclaw/browser', workbenchAbi: { mode: 'workbench', controlMode: 'browser' } } })
  assert.match(web, /controlMode: 'browser'/)
  assert.throws(() => renderWorkbenchEntry({ cfg: { ...cfg, workbenchAbi: { mode: 'workbench', controlMode: 'ppt' } } }), /controlMode 非法/)

  const host = renderWorkbenchHost({ ...cfg, journalFile: WORKBENCH_CFG.journalFile, envHome: WORKBENCH_CFG.envHome })
  assert.doesNotMatch(host, /controlMode\s*:/, 'setup 返回值不再重复 controlMode（适配器按 impl.controlMode 装配）')
  assert.doesNotMatch(host, /\bundefined\b/)
  assertParsesAsModule(t, host, 'workbench-host')
})

// ---------------------------------------------------------------------------
// 宿主模板的承载形态（document / service）与可配置语义表，2026-12-08
// ---------------------------------------------------------------------------

/* service 形态的最小合法配置 = browser 的真实形状（wall 再多一个 hasTools: false）。 */
const SERVICE_CFG = {
  pkgName: '@capyclaw/browser-workbench',
  ns: 'browser',
  nsLabel: 'Browser',
  envHome: 'BROWSER_BRIDGE_HOME',
  homeDefault: '.dsh-browser-bridge',
  layout: 'service',
  workbenchAbi: 'workbench',
}
const DOCUMENT_CFG = { ...WORKBENCH_CFG, workbenchAbi: 'workbench', journalFile: 'ppt-state.json' }

/* 文档内核的东西（取自 document 模板的 import 与局部变量名），service 宿主里一个都不许出现。 */
const DOCUMENT_KERNEL = /runtimeContextFromConfig|WorkspaceBackend|createWorkspaceAssetStore|journal|editorHost|\bbackend\b|checkpointProject/
/* 文档内核之外的「手写装配残留」：面装配属于内核适配器，两种形态都不许出现。 */
const NO_HAND_ASSEMBLY = /createPlugin\(|rawPlugin\(|tools\.register\(\{|OUTPUT_SCHEMA/

/** 抠出生成宿主里 relayOptions 的键序列（用来钉「与手写宿主逐字段等价」）。 */
function relayOptionKeys(source) {
  const block = source.slice(source.indexOf('const relayOptions = {'))
  const body = block.slice(0, block.indexOf('\n  }'))
  return [...body.matchAll(/^    (\w+)(?::|,)/gm)].map((match) => match[1])
}

/** 把生成宿主里的语义表那段源码跑起来，拿到真正的 semanticsFor（不停留在比文本）。 */
function evalSemanticsFor(source) {
  const block = source.match(/const (?:TOOL_SEMANTICS|DOMAIN_ARTIFACT)[\s\S]*?function semanticsFor\(name\) \{[^\n]*\}/)
  assert.ok(block, '生成宿主必须带语义表与 semanticsFor')
  return new Function(`${block[0]}\nreturn semanticsFor`)()
}

test('renderWorkbenchHost：不写 layout（或写 document）就是 document 形态，ppt / canvas 的内核装配不变', (t) => {
  for (const [label, cfg] of [['缺省', DOCUMENT_CFG], ['显式', { ...DOCUMENT_CFG, layout: 'document' }], ['null', { ...DOCUMENT_CFG, layout: null }]]) {
    const src = renderWorkbenchHost(cfg)
    assert.match(src, /export async function setup\(/, `${label}：workbench@1 的 setup 入口不变`)
    assert.match(src, /WorkspaceBackend/, `${label}：document 形态仍自建工作区后端`)
    assert.match(src, /editorHost/, `${label}：document 形态仍自建编辑器宿主`)
    /* 嵌入式守卫（webServer 必在）两种形态都有；区分形态的是头注释与 setup 的 service 语义。 */
  assert.doesNotMatch(src, /service 形态/, `${label}：不得混进 service 形态的模板`)
    assert.doesNotMatch(src, NO_HAND_ASSEMBLY, `${label}：面装配属于内核适配器`)
    assertParsesAsModule(t, src, `workbench-host-document-${label}`)
  }
  assert.equal(relayOptionKeys(renderWorkbenchHost(DOCUMENT_CFG)).includes('journalFile'), false)
})

test('renderWorkbenchHost：service 形态只起 relay 并交回工具面，不带文档内核（browser）', (t) => {
  const src = renderWorkbenchHost({ ...SERVICE_CFG, titleDefault: '浏览器工作台' })
  assertParsesAsModule(t, src, 'workbench-host-service')
  assert.doesNotMatch(src, /\bundefined\b|\[object Object\]/, '不得有插值残留')
  assert.doesNotMatch(src, DOCUMENT_KERNEL, 'service 形态不得引用 runtime context / 工作区后端 / 资产仓库工厂 / journal / editorHost')
  assert.doesNotMatch(src, /activity\s*:/, 'service 形态不返回 activity（台账走适配器的默认条目）')
  assert.doesNotMatch(src, NO_HAND_ASSEMBLY, '面装配属于内核适配器')

  /* 必填字段里没有 journalFile；宿主目录三级回退。 */
  assert.match(
    src,
    /\(config && config\.hostDir\)\s*\|\|\s*process\.env\.BROWSER_BRIDGE_HOME\s*\|\|\s*path\.join\(os\.homedir\(\), '\.dsh-browser-bridge'\)/,
    '宿主目录：config.hostDir → BROWSER_BRIDGE_HOME → ~/.dsh-browser-bridge',
  )
  /* relay 选项：与 browser 手写宿主逐字段、同顺序等价。 */
  assert.deepEqual(relayOptionKeys(src), [
    'packageDir', 'hostDir', 'assetStore', 'assetService', 'engineConfig', 'exec', 'serviceHost', 'toolHost',
    'strictPort', 'allowReuse', 'getWorkStore', 'webServer', 'mountPrefix',
  ])
  assert.match(src, /requireApi\(host\.serviceHost, 'serviceHost'\)/)
  assert.match(src, /requireApi\(host\.toolHost, 'toolHost'\)/)
  assert.match(src, /requireApi\(host\.assets, 'assets'\)/)
  assert.match(src, /assetService\.createFileStore\(\{ dir: path\.join\(hostDir, 'assets'\) \}\)/, '资产：资产服务的文件仓库，落在宿主目录 assets/')
  assert.match(src, /const engineConfig = \(config && config\.engine\) \|\| null/)
  assert.match(src, /const exec = osPort\?\.exec \|\| null/)
  assert.match(src, /strictPort: config\?\.strictPort != null \? !!config\.strictPort : false/)
  assert.match(src, /allowReuse: config\?\.allowReuse != null \? !!config\.allowReuse : true/)
  assert.match(src, /getWorkStore: \(\) => sessionState\(\)/)
  assert.match(src, /import \{ sessionState \} from '\.\/shared\/kit\/store\/session-state\.mjs'/)
  assert.match(src, /\(config && config\.mountPath\) \|\| '\/capyclaw\/browser'/, '承载前缀缺省 /capyclaw/<ns>')
  assert.match(src, /await import\('\.\/relay\.mjs'\)/)

  /* 返回值：不返回 activity。 */
  assert.match(src, /registry: relay\.tools,/)
  assert.match(src, /editorUrl: relay\.editorUrl,/)
  assert.match(
    src,
    /selfCheck: \(\) => \(\{\s*mode: relay\.mode,\s*reused: relay\.reused === true,\s*editorAvailable: Boolean\(relay\.editorUrl\),\s*hasToolsService: Boolean\(host\.tools\),?\s*\}\)/,
  )

  /* 标题缺省与日志文案沿用 browser 手写宿主。 */
  assert.match(src, /const title = \(config && config\.title\) \|\| '浏览器工作台'/)
  assert.match(src, /`\[browser-workbench\] 复用已运行的桥: \$\{relay\.url\}`/)
  assert.match(src, /: `\[browser-workbench\] 桥已就绪: \$\{relay\.url\}`/)
  assert.match(
    src,
    /`\[browser-workbench\] 工作台: \$\{relay\.editorUrl\}（\$\{relay\.mode === 'embedded' \? '挂在宿主路由，无端口' : '独立端口'\}）`/,
  )
  assert.match(src, /console\.log\('\[browser-workbench\] 桥已停止'\)/)

  /* 没配语义表：空表 + 空缺省，不出现 DOMAIN_ARTIFACT；跑起来也确实如此。 */
  assert.match(src, /const TOOL_SEMANTICS = \{\}\nconst DEFAULT_SEMANTICS = \{ produces: \[\], consumes: \[\] \}\nfunction semanticsFor\(name\) \{ return TOOL_SEMANTICS\[name\] \|\| DEFAULT_SEMANTICS \}/)
  assert.doesNotMatch(src, /DOMAIN_ARTIFACT/)
  const semanticsFor = evalSemanticsFor(src)
  assert.deepEqual(semanticsFor('browser_navigate'), { produces: [], consumes: [] })
  assert.deepEqual(semanticsFor('no-such-tool'), { produces: [], consumes: [] })
})

test('renderWorkbenchHost：service 形态的标题缺省——没有 titleDefault 就是「<nsLabel> 工作台」', () => {
  assert.match(renderWorkbenchHost({ ...SERVICE_CFG, ns: 'demo', nsLabel: 'Demo' }), /\|\| 'Demo 工作台'\n/)
  assert.match(renderWorkbenchHost({ ...SERVICE_CFG, ns: 'demo', nsLabel: '' }), /\|\| 'demo 工作台'\n/)
  assert.match(renderWorkbenchHost({ ...SERVICE_CFG, titleDefault: '' }), /\|\| 'Browser 工作台'\n/)
})

test('renderWorkbenchHost：service 形态 hasTools: false（wall）——空注册表，不碰 toolHost / assets / 引擎 / exec', (t) => {
  const src = renderWorkbenchHost({
    ...SERVICE_CFG,
    pkgName: '@capyclaw/wall-workbench',
    ns: 'wall',
    nsLabel: 'Wall',
    envHome: 'WALL_BRIDGE_HOME',
    homeDefault: '.dsh-wall-bridge',
    hasTools: false,
    titleDefault: '展示墙',
    logNoun: '墙',
    pageLogLabel: '展示墙',
  })
  assertParsesAsModule(t, src, 'workbench-host-service-notools')
  assert.doesNotMatch(src, /\bundefined\b|\[object Object\]/)
  assert.doesNotMatch(src, DOCUMENT_KERNEL)
  assert.doesNotMatch(src, /activity\s*:/)
  assert.doesNotMatch(src, /\btoolHost\b|assets|assetStore|assetService|engineConfig|\bexec\b|\bosPort\b/, '零工具工作台不碰工具宿主 / 资产 / 引擎配置 / 进程端口')
  assert.match(src, /export async function setup\(\{ config = \{\}, host = \{\} \}\) \{$/m, '签名里没有 os 端口')
  assert.deepEqual(relayOptionKeys(src), ['packageDir', 'hostDir', 'serviceHost', 'strictPort', 'allowReuse', 'getWorkStore', 'webServer', 'mountPrefix'])
  assert.match(src, /registry: \{ TOOLS: \[\], TOOL_IMPL: \{\} \},/)
  assert.match(src, /editorAvailable: true,\s*hasToolsService: false,/, '自检口径沿用 wall 手写宿主')
  assert.match(src, /\(config && config\.mountPath\) \|\| '\/capyclaw\/wall'/)
  assert.match(src, /\|\| '展示墙'\n/)
  assert.match(src, /`\[wall-workbench\] 复用已运行的墙: \$\{relay\.url\}`/)
  assert.match(src, /: `\[wall-workbench\] 墙已就绪: \$\{relay\.url\}`/)
  assert.match(src, /`\[wall-workbench\] 展示墙: \$\{relay\.editorUrl\}（\$\{relay\.mode === 'embedded' \? '挂在宿主路由，无端口' : '独立端口'\}）`/)
  assert.match(src, /console\.log\('\[wall-workbench\] 墙已停止'\)/)
})

test('renderWorkbenchHost：layout 非法 / service 缺必填字段，构建期就抛错', () => {
  assert.throws(
    () => renderWorkbenchHost({ ...SERVICE_CFG, layout: 'sever' }),
    /browser 的 host\.layout 非法：只能是 'document' \| 'service'，收到 "sever"（在 build-plugin\.mjs 的 host: \{ layout \} 里改；不写 = 'document'）/,
  )
  assert.throws(() => renderWorkbenchHost({ ...SERVICE_CFG, envHome: undefined }), /service host 配置 缺少字段：envHome/)
  assert.throws(() => renderWorkbenchHost({ ...SERVICE_CFG, homeDefault: '' }), /service host 配置 缺少字段：homeDefault/)
})

/* ── workbenchAbi 必填（2026-12-09）：raw@1 宿主模板已删除，workbench@1 是唯一形态 ──────────
 * 缺省或别的值在两种形态（document / service）下都在构建期抛错，报错点名 build-plugin.mjs 的写法。 */
const ABI_REQUIRED = /workbenchAbi 必填且只能是 'workbench'（或 \{ mode: 'workbench', controlMode\? \}），收到 .*——在 build-plugin\.mjs 里写 workbenchAbi: 'workbench'/

test('renderWorkbenchHost：workbenchAbi 缺失或非法 → 构建期抛错（不再有 raw@1 缺省形态）', () => {
  for (const [label, cfg] of [['document', WORKBENCH_CFG], ['service', SERVICE_CFG]]) {
    const { workbenchAbi: _dropped, ...rest } = cfg
    for (const [how, override] of [['缺失', {}], ['raw', { workbenchAbi: 'raw' }], ['mode:raw', { workbenchAbi: { mode: 'raw' } }], ['空串', { workbenchAbi: '' }]]) {
      assert.throws(
        () => renderWorkbenchHost({ ...rest, ...override }),
        (error) => ABI_REQUIRED.test(error.message) && error.message.startsWith(`${cfg.ns}：`),
        `${label} / ${how}`,
      )
    }
  }
  /* 两种合法写法照常出模板。 */
  assert.match(renderWorkbenchHost(DOCUMENT_CFG), /export async function setup\(/)
})

test('runBridgeBuild：workbenchAbi 缺失或非法 → 写盘前抛错，并点名 build-plugin.mjs 的写法', async (t) => {
  const root = tempDir(t)
  const config = {
    ns: 'demo', nsLabel: 'Demo', contractFile: 'demo-contract.json',
    workbenchDir: 'capyclaw-demo-workbench', suiteDir: 'capyclaw-demo-suite',
    workbench: { pkgName: '@capyclaw/demo-workbench' },
    host: { pkgName: '@capyclaw/demo-workbench', ns: 'demo', envHome: 'DEMO_HOME', homeDefault: '.dsh-demo', journalFile: 'demo.json' },
  }
  await assert.rejects(
    () => runBridgeBuild({ root, config, checkOnly: false }),
    (error) => error instanceof Error && ABI_REQUIRED.test(error.message) && error.message.startsWith('demo：'),
  )
  await assert.rejects(
    () => runBridgeBuild({ root, config: { ...config, workbenchAbi: 'raw' }, checkOnly: false }),
    /demo：workbenchAbi 必填/,
  )
  /* 写盘前就抛：临时目录里不得出现任何产物。 */
  assert.deepEqual(fs.readdirSync(root), [], '必填闸先于一切 ctx.writeChecked')
})

test('renderWorkbenchHost：产物只剩 workbench@1 形态——不含已删除 raw@1 宿主模板的装配片段（golden）', () => {
  /* 标识符取自已删除的 raw@1 宿主模板：面装配兜底 resolveWorkbenchFaces / safeGet(ctx)、
   * portal 扫描 loadPortal、写死的旧语义表 renderToolSemanticsLegacy、手写面装配循环。
   * 三种形态（document / service / service 无工具）的产物里一个都不许再出现。 */
  const RAW_HOST_MARKERS = /resolveWorkbenchFaces|renderToolSemanticsLegacy|loadPortal|faces\.attachToolFace|faces\.attachHostProbe|safeGet\(ctx/
  const shapes = [
    ['document', DOCUMENT_CFG],
    ['document(headless)', { ...DOCUMENT_CFG, editorPackage: { dir: 'capyclaw-ppt-editor', pkgName: '@capyclaw/ppt-editor' } }],
    ['service', SERVICE_CFG],
    ['service(hasTools: false)', { ...SERVICE_CFG, hasTools: false }],
  ]
  for (const [label, cfg] of shapes) {
    const src = renderWorkbenchHost(cfg)
    assert.doesNotMatch(src, RAW_HOST_MARKERS, '`${label}：不得残留 raw@1 宿主装配片段`')
    assert.doesNotMatch(src, /export const (name|inject) =/, '`${label}：宿主不再自带插件声明（在入口 plugin.mjs）`')
    assert.doesNotMatch(src, /ppt-suite|canvas-suite|browser-suite/, '`${label}：不得残留写死的套件名`')
  }
  /* 模板源码本身也不得再有套件名条件判断。 */
  const template = fs.readFileSync(path.join(REPO_ROOT, 'tooling/build/bridge-build.mjs'), 'utf8')
  assert.doesNotMatch(template, /ns === '(ppt|canvas|browser|wall)'|=== '(ppt|canvas|browser|wall)'/, '模板与 helper 不得按套件名特判')
})

test('renderWorkbenchHost：headless 分支只在声明 editorPackage 时织入（workbench@1 形态）', (t) => {
  /* 不声明 editorPackage：不得出现拆包 headless 逻辑，保证共享模板改动不影响其它 bridge 的产物字节
   * （自检里的 editorAvailable 恒为 true 字面量，不读 relay）。 */
  const plain = renderWorkbenchHost({ ...DOCUMENT_CFG, ns: 'canvas' })
  assert.doesNotMatch(plain, /editorAvailable === false|relay\.editorAvailable/, '未拆包的 bridge 不得读 relay.editorAvailable')
  assert.match(plain, /editorAvailable: true,/, '未拆包时自检恒报编辑器可用')
  assertParsesAsModule(t, plain, 'workbench-host-plain')

  /* 声明 editorPackage（ppt 形态）：headless 分支织入自检与日志。 */
  const split = renderWorkbenchHost({ ...DOCUMENT_CFG, editorPackage: { dir: 'capyclaw-ppt-editor', pkgName: '@capyclaw/ppt-editor' } })
  assert.match(split, /editorAvailable: relay\.editorAvailable !== false/, '自检要报 editorAvailable')
  assert.match(split, /未安装编辑器成员包（headless）/, 'headless 日志要有提示')
  assert.doesNotMatch(split, /\bundefined\b/)
  assertParsesAsModule(t, split, 'workbench-host-split')
})

test('renderWorkbenchHost：语义表由 cfg.toolSemantics 决定（模板不再内置任何套件的表）', (t) => {
  const src = renderWorkbenchHost({
    ...SERVICE_CFG,
    toolSemantics: {
      domainArtifact: 'artifact:deck',
      groups: [
        { comment: '产物导出 / 截图', tools: { deck_export: { produces: ['artifact:file/pptx'], consumes: ['artifact:deck'] } } },
        { tools: { deck_task: { produces: ['result:status'], consumes: [] } } },
      ],
      tools: { deck_history: { produces: ["it's"], consumes: ['a\\b'] } },
    },
  })
  assert.match(
    src,
    /const DOMAIN_ARTIFACT = 'artifact:deck'\nconst TOOL_SEMANTICS = \{\n  \/\* 产物导出 \/ 截图 \*\/\n  deck_export: \{ produces: \['artifact:file\/pptx'\], consumes: \['artifact:deck'\] \},\n  deck_task: \{ produces: \['result:status'\], consumes: \[\] \},\n  deck_history: \{ produces: \['it\\'s'\], consumes: \['a\\\\b'\] \},\n\}\nconst DEFAULT_SEMANTICS = \{ produces: \['result:status'\], consumes: \[DOMAIN_ARTIFACT\] \}\nfunction semanticsFor\(name\) \{ return TOOL_SEMANTICS\[name\] \|\| DEFAULT_SEMANTICS \}/,
  )
  assertParsesAsModule(t, src, 'workbench-host-semantics')
  const semanticsFor = evalSemanticsFor(src)
  assert.deepEqual(semanticsFor('deck_export'), { produces: ['artifact:file/pptx'], consumes: ['artifact:deck'] })
  assert.deepEqual(semanticsFor('deck_history'), { produces: ["it's"], consumes: ['a\\b'] }, '字符串字面量转义后语义不变')
  assert.deepEqual(semanticsFor('deck_task'), { produces: ['result:status'], consumes: [] })
  assert.deepEqual(semanticsFor('no-such-tool'), { produces: ['result:status'], consumes: ['artifact:deck'] }, '未登记的工具落缺省条目')

  /* 只给 tools（不给 groups / domainArtifact）也合法：平铺表，无 DOMAIN_ARTIFACT。 */
  const flat = renderWorkbenchHost({ ...DOCUMENT_CFG, toolSemantics: { tools: { deck_task: { produces: ['result:status'], consumes: [] } } } })
  assert.match(flat, /const TOOL_SEMANTICS = \{\n  deck_task: \{ produces: \['result:status'\], consumes: \[\] \},\n\}\nconst DEFAULT_SEMANTICS = \{ produces: \[\], consumes: \[\] \}/)
  assert.doesNotMatch(flat, /DOMAIN_ARTIFACT/)
})

test('renderWorkbenchHost：toolSemantics 形状非法即构建期抛错，错误点名套件与字段', () => {
  const entry = { produces: ['result:status'], consumes: [] }
  const bad = [
    [{ toolSemantics: [] }, /browser 的 host\.toolSemantics 必须是对象/],
    [{ toolSemantics: 'deck' }, /browser 的 host\.toolSemantics 必须是对象/],
    [{ toolSemantics: { nope: 1 } }, /browser 的 host\.toolSemantics 含未知字段：nope（只认 domainArtifact \/ groups \/ tools）/],
    [{ toolSemantics: { domainArtifact: '' } }, /host\.toolSemantics\.domainArtifact 必须是非空字符串/],
    [{ toolSemantics: { domainArtifact: 7 } }, /host\.toolSemantics\.domainArtifact 必须是非空字符串/],
    [{ toolSemantics: { groups: {} } }, /host\.toolSemantics\.groups 必须是数组/],
    [{ toolSemantics: { groups: [{ tools: entry }] } }, /host\.toolSemantics\.groups\[0\]\.tools 必须是对象/],
    [{ toolSemantics: { groups: [{ tools: {}, extra: true }] } }, /host\.toolSemantics\.groups\[0\] 含未知字段：extra/],
    [{ toolSemantics: { groups: [{ comment: 'a */ b', tools: {} }] } }, /groups\[0\]\.comment 必须是单行字符串且不含 '\*\/'/],
    [{ toolSemantics: { groups: [{ comment: '两\n行', tools: {} }] } }, /groups\[0\]\.comment 必须是单行字符串且不含 '\*\/'/],
    [{ toolSemantics: { tools: [] } }, /host\.toolSemantics\.tools 必须是对象/],
    [{ toolSemantics: { tools: { deck_task: null } } }, /host\.toolSemantics\.tools\.deck_task 必须是对象/],
    [{ toolSemantics: { tools: { 'not a name': entry } } }, /不是合法标识符/],
    [{ toolSemantics: { tools: { deck_task: { produces: 'result:status', consumes: [] } } } }, /deck_task\.produces 必须是字符串数组/],
    [{ toolSemantics: { tools: { deck_task: { produces: [], consumes: [1] } } } }, /deck_task\.consumes 必须是字符串数组/],
    [{ toolSemantics: { tools: { deck_task: { produces: [], consumes: [], note: 'x' } } } }, /deck_task 含未知字段：note（只认 produces \/ consumes）/],
    [{ toolSemantics: { groups: [{ tools: { deck_task: entry } }], tools: { deck_task: entry } } }, /重复登记了工具 deck_task/],
  ]
  for (const [override, pattern] of bad) {
    assert.throws(() => renderWorkbenchHost({ ...SERVICE_CFG, ...override }), pattern, JSON.stringify(override))
  }
})

test('trimLogTail：只在超长时截，截完第一行必是整条日志的开头', () => {
  const line = (n) => Buffer.from(`[2026-12-08T00:00:${String(n % 60).padStart(2, '0')}.000Z] entry ${String(n).padStart(3, '0')} ${'x'.repeat(40)}\n`)
  const log = (count) => Buffer.concat(Array.from({ length: count }, (_, i) => line(i)))

  /* 不超长：原样返回（同一引用）。 */
  const small = log(3)
  assert.equal(trimLogTail(small, small.length), small)
  assert.equal(trimLogTail(small, small.length + 1), small)

  /* 超长：不超过 maxBytes，首字符是整行的开头（不留半行），尾行完整，且是原日志的尾部。 */
  const big = log(200)
  const trimmed = trimLogTail(big, 1024)
  assert.ok(trimmed.length > 0 && trimmed.length <= 1024, `截后长度 ${trimmed.length}`)
  assert.equal(trimmed.toString().startsWith('['), true, '截后不得留半行')
  assert.equal(trimmed.toString().endsWith('\n'), true, '尾行必须完整')
  assert.equal(big.toString().endsWith(trimmed.toString()), true, '必须保留尾部')

  /* 截点恰好落在行首：一个字节都不多丢。 */
  const two = Buffer.concat([line(1), line(2)])
  assert.equal(trimLogTail(two, line(1).length).toString(), line(2).toString())

  /* 整段没有换行：原样返回（宁可多留，不写空日志）。 */
  const noNewline = Buffer.alloc(4096, 0x61)
  assert.equal(trimLogTail(noNewline, 1024), noNewline)
  /* 截点之后只剩半行、没有可落地的换行：原样返回。 */
  const halfTail = Buffer.concat([line(1), Buffer.from('half line without newline')])
  assert.equal(trimLogTail(halfTail, 8), halfTail)
})

test('两种宿主形态内嵌同一份 trimLogTail：源码逐字等于导出函数，且内嵌的那份真的能跑', () => {
  const source = trimLogTail.toString()
  const shapes = [
    ['document', DOCUMENT_CFG],
    ['service', SERVICE_CFG],
    ['service(hasTools: false)', { ...SERVICE_CFG, hasTools: false }],
  ]
  for (const [label, cfg] of shapes) {
    const src = renderWorkbenchHost(cfg)
    assert.ok(src.includes(source), `${label} 宿主必须内嵌 trimLogTail 原文`)
    assert.match(src, /fs\.writeFileSync\(file, trimLogTail\(fs\.readFileSync\(file\), 128 \* 1024\)\)/, `${label}：诊断日志超过 256KB 时按整行截到 128KB`)
    assert.match(src, /fs\.statSync\(file\)\.size > 256 \* 1024/, `${label}：256KB 触发线不变`)
    assert.doesNotMatch(src, /subarray\(buf\.length - 128 \* 1024\)/, `${label}：旧的按字节截断（会留半行）必须消失`)
  }
  /* 把内嵌的那份抠出来执行，与导出函数行为一致（防「文本相同但语义漂移」的盲目信任）。 */
  const service = renderWorkbenchHost(SERVICE_CFG)
  const embedded = service.slice(service.indexOf('function trimLogTail('), service.indexOf('\n}\n', service.indexOf('function trimLogTail(')) + 3)
  const embeddedFn = new Function(`return ${embedded}`)()
  const big = Buffer.concat(Array.from({ length: 400 }, (_, i) => Buffer.from(`[entry ${i}] ${'y'.repeat(60)}\n`)))
  for (const maxBytes of [0, 1, 61, 1024, 4000, big.length, big.length + 1]) {
    assert.deepEqual(Buffer.from(embeddedFn(big, maxBytes)), Buffer.from(trimLogTail(big, maxBytes)), `maxBytes=${maxBytes}`)
  }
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