#!/usr/bin/env node
/**
 * App 脚手架：一步生成「接入即合规」的 direct app 骨架。
 *
 * 产物按 docs/APP-STANDARD.md 的十条规则成型，并且可运行：
 *   - 表面走内核标准接口 workbench@1（不碰 ctx、不需要 raw 豁免）；
 *   - 一个真实可调用的示例工具 + 能力路由卡（工具名统一前缀）；
 *   - HTTP 面 + MCP 入口 + 静态 UI（embed.js / visibility.js 用内核呈现面提供的，不自带）；
 *   - 套件清单（含 surfaceLifecycle 声明）+ cordis 编排 + 一个技能；
 *   - 不起宿主的契约测试（真实的 tool-host / service-host）。
 *
 * 「必过闸」是结构保证：生成前用与闸相同的口径（lib/app-shape.mjs）查工具前缀 /
 * 技能名 / 挂载路径冲突；生成后 scripts/test/app-scaffold.test.mjs 拿真实产物跑闸与拼装。
 *
 * 用法：
 *   node tooling/build/app-scaffold.mjs --id demo --title "演示工作台" \
 *     [--tool-prefix demo_] [--skill demo] [--mount-path /capyclaw/demo] [--out layers/l3-suites] [--force]
 * 然后：补 ROUTING / SKILL.md 里标了 TODO 的文案 → 加自己的工具 →
 *       npm run check:apps → npm run assemble -- --app demo →
 *       node tooling/build/check-workbench-conformance.mjs demo（七面自检）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { composeSuites, renderCordisPatch } from '@capyclaw/suite-kit'

import { APPS, appProjectDir, resolveSuiteDir } from './apps.mjs'
import { REPO_ROOT, basePackageVersion } from './base.mjs'
import { suiteClaims } from './lib/app-shape.mjs'
import { expandBasePackages } from './lib/manifest-base.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BUILD = HERE
export const DEFAULT_OUT_ROOT = path.join(REPO_ROOT, 'layers', 'l3-suites')
const SUITE_KIT = path.join(REPO_ROOT, 'layers', 'l2-libraries', 'capyclaw-suite-kit')

/** 工作台成员运行时用到的底座包（版本取底座当前版本，不写死数字）。 */
export const WORKBENCH_DEPS = Object.freeze(['@capyclaw/foundation', '@capyclaw/plugin-kit', '@capyclaw/service-host', '@capyclaw/suite-kit', '@capyclaw/tool-host'])
export const SKILL_DEPS = Object.freeze(['@capyclaw/foundation'])
export const APP_VERSION = '0.1.0'

const ID_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/
const TOOL_PREFIX_PATTERN = /^[a-z][a-z0-9]*_$/
const MOUNT_PATH_PATTERN = /^\/[a-z0-9]+(?:[-/][a-z0-9]+)*$/
const RESERVED_IDS = new Set(['capyclaw'])

const HELP = `App 脚手架：生成一个接入即合规、可直接运行的 direct app 骨架。

用法：
  node tooling/build/app-scaffold.mjs --id <id> --title "<标题>" [选项]

选项：
  --id <kebab-id>          app id = 目录名 = 领域名 = 包名后缀，三处只有一个真源（必填）
  --title <标题>           给人看的名字，单行（必填）
  --tool-prefix <前缀>     工具名前缀，默认 "<id>_"，如 demo_ → demo_ping
  --skill <技能名>         技能名，默认与 id 相同
  --mount-path <路径>      挂载路径，默认 /capyclaw/<id>
  --out <目录>             输出根目录，默认 layers/l3-suites
  --force                  覆盖脚手架自己生成的那几个文件（不动其它文件）
  --help                   本说明

生成后：补齐标了 TODO 的文案 → 加自己的工具 → npm run check:apps → npm run assemble -- --app <id>
规范：docs/APP-STANDARD.md`

const toPosix = (p) => p.split(path.sep).join('/')

function parseArgs(argv) {
  const args = { help: false, force: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') { args.help = true; continue }
    if (arg === '--force') { args.force = true; continue }
    const eq = arg.indexOf('=')
    const key = eq === -1 ? arg : arg.slice(0, eq)
    const value = eq === -1 ? argv[i + 1] : arg.slice(eq + 1)
    if (!['--id', '--title', '--tool-prefix', '--skill', '--mount-path', '--out'].includes(key)) throw new Error(`未知参数：${arg}`)
    if (value === undefined || (eq === -1 && value.startsWith('--'))) throw new Error(`${key} 缺少取值`)
    if (eq === -1) i += 1
    args[key.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value
  }
  if (args.help) return args
  if (args.id && ID_PATTERN.test(args.id)) {
    args.toolPrefix = args.toolPrefix || `${args.id}_`
    args.skill = args.skill || args.id
    args.mountPath = args.mountPath || `/capyclaw/${args.id}`
  }
  args.out = path.resolve(args.out || DEFAULT_OUT_ROOT)
  return args
}

/** 用法校验：返回错误列表（空 = 合法）。 */
function validateArgs(args) {
  const errors = []
  if (!args.id) errors.push('缺少 --id')
  else if (!ID_PATTERN.test(args.id)) errors.push(`--id 必须是小写 kebab-case（字母开头，如 demo、linux-sandbox），实际：${args.id}`)
  else if (RESERVED_IDS.has(args.id)) errors.push(`--id ${args.id} 是保留 id`)
  if (!args.title) errors.push('缺少 --title')
  else if (args.title.length > 40 || /[\r\n]/.test(args.title)) errors.push('--title 必须是不超过 40 字的单行文字')
  if (args.toolPrefix && !TOOL_PREFIX_PATTERN.test(args.toolPrefix)) errors.push(`--tool-prefix 必须是小写字母开头、下划线结尾（如 demo_），实际：${args.toolPrefix}`)
  if (args.skill && !ID_PATTERN.test(args.skill)) errors.push(`--skill 必须是小写 kebab-case（字母开头），实际：${args.skill}`)
  if (args.mountPath && !MOUNT_PATH_PATTERN.test(args.mountPath)) errors.push(`--mount-path 必须形如 /capyclaw/demo（小写，不带尾斜杠），实际：${args.mountPath}`)
  return errors
}

/** 读现有 app 已占用的工具前缀 / 技能名 / 挂载路径；没构建的 bridge app 读不到清单，跳过（闸仍是权威）。 */
function existingClaims(apps) {
  const claims = { tools: new Map(), skills: new Map(), mountPaths: new Map() }
  for (const app of apps) {
    const suiteDir = resolveSuiteDir(app)
    const manifestFile = path.join(suiteDir, 'dsh-suite.json')
    if (!fs.existsSync(manifestFile)) continue
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    const claimed = suiteClaims(manifest)
    for (const kind of ['tools', 'skills', 'mountPaths']) for (const claim of claimed[kind]) claims[kind].set(claim, app.id)
  }
  return claims
}

/** R6 冲突预检：与闸同一口径，生成前就拦住。--force 表示「重铺这个 app 自己的脚手架文件」，只豁免与它自己的冲突。 */
function findConflicts(args, { apps = APPS } = {}) {
  const errors = []
  const self = apps.find((app) => app.id === args.id)
  if (self && !args.force) errors.push(`app id ${args.id} 已注册（${toPosix(path.relative(REPO_ROOT, appProjectDir(self)))}），要重铺脚手架文件请加 --force`)
  const dir = path.resolve(args.out || DEFAULT_OUT_ROOT, args.id)
  if (fs.existsSync(dir) && fs.readdirSync(dir).length && !args.force) errors.push(`目录已存在且非空：${toPosix(path.relative(REPO_ROOT, dir))}（要覆盖脚手架文件请加 --force）`)
  /* 占用者是本 app 自己的不算冲突（--force 重铺）；别人的才算。 */
  const taken = (owner) => owner !== args.id
  const claims = existingClaims(apps.filter((app) => app.id !== args.id || !args.force))
  const toolPattern = `${args.toolPrefix}*`
  if (claims.tools.has(toolPattern) && taken(claims.tools.get(toolPattern))) errors.push(`工具前缀 ${toolPattern} 已被 ${claims.tools.get(toolPattern)} 占用，换一个 --tool-prefix`)
  if (claims.skills.has(args.skill) && taken(claims.skills.get(args.skill))) errors.push(`skill 名 ${args.skill} 已被 ${claims.skills.get(args.skill)} 占用，换一个 --skill`)
  if (claims.mountPaths.has(args.mountPath) && taken(claims.mountPaths.get(args.mountPath))) errors.push(`挂载路径 ${args.mountPath} 已被 ${claims.mountPaths.get(args.mountPath)} 占用，换一个 --mount-path`)
  return errors
}

/** 底座包的当前版本（脚手架不写死版本数字；底座升级后新 app 自然跟上）。 */
export function baseVersions(names = WORKBENCH_DEPS) {
  const versions = {}
  for (const name of names) {
    const version = basePackageVersion(name)
    if (!version) throw new Error(`读不到底座包 ${name} 的版本（它自己的 dsh-suite.json）`)
    versions[name] = `^${version}`
  }
  return versions
}

const js = (value) => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
const html = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const json = (value) => `${JSON.stringify(value, null, 2)}\n`
/** id → PascalCase：scaffold-probe → ScaffoldProbe（拼出 createScaffoldProbeWorkbench 这样的标识符）。 */
const camel = (id) => id.replace(/(?:^|-)([a-z0-9])/g, (_, c) => c.toUpperCase())

/**
 * 渲染整个 app（不写盘，返回相对路径 → 文本；底座版本缺省取此刻仓库里的）。
 * @param {object} args 已通过 validateArgs 的参数
 * @param {{ versions?: object, schemaDir?: string }} context versions = { '@capyclaw/x': '^1.2.3' }
 */
export function renderApp(args, { versions = baseVersions(), schemaDir = REPO_ROOT } = {}) {
  const { id, title } = args
  const workbenchName = `@capyclaw/${id}-workbench`
  const skillName = `@capyclaw/${id}-skill-${args.skill}`
  const relFrom = (target) => toPosix(path.relative(path.resolve(schemaDir, args.out || DEFAULT_OUT_ROOT, id), target))
  const depList = (names) => Object.fromEntries(names.map((name) => [name, versions[name]]))

  const manifest = {
    $schema: relFrom(path.join(SUITE_KIT, 'suite.schema.json')),
    title: `${title}套件`,
    description: `${title}：一个 app（= 一个可安装套件），底座按名引用、随拼装展开。`,
    base: ['@capyclaw/tool-host', '@capyclaw/service-host'],
    packages: {
      [workbenchName]: {
        role: 'runtime',
        version: APP_VERSION,
        path: './workbench',
        requires: { capabilities: { 'host.http': '^1.0.0', 'tools.registry': '^1.0.0', 'tools.descriptors': '^1.1.0' } },
        provides: {
          tools: [`${args.toolPrefix}*`],
          capabilities: { [`${id}.surfaceLifecycle`]: '1.0.0' },
        },
        surfaceLifecycle: { hooks: ['onVisibility', 'suspendRender', 'resumeRender', 'rehydrate'], headlessObservation: true },
      },
      [skillName]: {
        role: 'skills',
        version: APP_VERSION,
        path: './skill',
        requires: { [workbenchName]: `^${APP_VERSION}` },
        provides: { skills: [args.skill] },
      },
    },
    rows: [
      { id: `${id}-workbench`, name: workbenchName, config: { mountPath: args.mountPath } },
      { id: `${id}-skill-${args.skill}`, name: skillName },
    ],
    checks: [],
  }

  /* cordis.patch.yml 不手写：与 compose-suite.mjs 走同一条组合器路径（底座按名展开 → 组合 → 渲染），
   * 生成物与日后重跑 npm run suite:compose 的结果逐字节相同。 */
  const patch = () => {
    /* 组合器要清单身份；标准做法是不写进清单、由同目录 package.json 继承（name 去 @scope/ 前缀）。
     * 此刻还没落盘，按同一条规则在内存里补上。 */
    const identity = { name: `${id}-suite`, version: APP_VERSION }
    const expanded = JSON.parse(JSON.stringify({ ...identity, ...manifest }))
    const base = expandBasePackages(expanded)
    const composed = composeSuites([{ manifest: expanded, dir: path.resolve(args.out || DEFAULT_OUT_ROOT, id), file: '' }])
    const errors = [...base.errors, ...composed.errors]
    if (!base.ok || !composed.ok) throw new Error(`清单组合不通过：\n${errors.join('\n')}`)
    return renderCordisPatch(composed.rows)
  }

  const suiteBin = relFrom(path.join(SUITE_KIT, 'bin', 'dsh-suite.mjs'))
  const composeBin = relFrom(path.join(BUILD, 'compose-suite.mjs'))
  const files = {
    'capyclaw.app.json': json({
      $schema: relFrom(path.join(BUILD, 'app-declaration.schema.json')),
      kind: 'direct',
      title,
      surface: workbenchName,
      hasTools: true,
    }),
    'dsh-suite.json': json(manifest),
    'package.json': json({
      name: `@capyclaw/${id}-suite`,
      version: APP_VERSION,
      description: `${title}套件（清单 + 成员编排）`,
      private: true,
      type: 'module',
      scripts: {
        'suite:validate': `node ${suiteBin} validate .`,
        'suite:compose': `node ${composeBin} .`,
        test: 'npm --prefix workbench test',
      },
      license: 'MIT',
      /* 安装侧只认带 dsh.bundle.patch 的包（见 plugin-release 闸）：缺这一项
       * DSH 不会把套件当 profile 层加载，app 装了也「看不见」。成员包不得声明
       * 这一项（dsh.member），只有套件外壳声明。 */
      dsh: {
        bundle: { patch: './cordis.patch.yml' },
        suite: './dsh-suite.json',
        category: 'service',
        platform: 'both',
      },
    }),
    'cordis.patch.yml': patch(),
    'workbench/package.json': json({
      name: workbenchName,
      version: APP_VERSION,
      description: `${title}——宿主工作台表面（workbench@1）`,
      type: 'module',
      main: 'plugin.mjs',
      exports: { '.': './plugin.mjs', './package.json': './package.json' },
      engines: { node: '>=20' },
      dsh: { member: true, category: 'service', platform: 'both', requires: { capabilities: { 'os.workbench': '^1.0.0' } } },
      meta: { title, description: `${title}：工具面 + HTTP 面 + 静态 UI` },
      scripts: { test: 'node --test --test-isolation=none test/*.test.mjs' },
      files: ['plugin.mjs', 'lib/', 'ui/'],
      dependencies: depList(WORKBENCH_DEPS),
      license: 'MIT',
      private: true,
    }),
    'workbench/plugin.mjs': workbenchPlugin(args, workbenchName),
    'workbench/lib/host.mjs': workbenchHost(args),
    'workbench/lib/workbench.mjs': workbenchRuntime(args),
    'workbench/lib/tools.mjs': workbenchTools(args),
    'workbench/lib/routing.mjs': routingCard(args),
    'workbench/ui/index.html': pageIndex(args),
    'workbench/ui/app.js': pageApp(args),
    'workbench/ui/style.css': pageStyle(),
    'workbench/test/workbench.test.mjs': workbenchTest(args),
    'skill/package.json': json({
      name: skillName,
      version: APP_VERSION,
      description: `${title}的技能包`,
      type: 'module',
      main: 'plugin.mjs',
      exports: { '.': './plugin.mjs', './package.json': './package.json' },
      engines: { node: '>=20' },
      dsh: { bundle: { patch: './cordis.patch.yml' }, category: 'skills', platform: 'both' },
      meta: { title, description: `${title}的技能` },
      files: ['plugin.mjs', 'skills/', 'cordis.patch.yml', 'README.md'],
      dependencies: depList(SKILL_DEPS),
      license: 'MIT',
      private: true,
    }),
    'skill/plugin.mjs': skillPlugin(args, skillName),
    'skill/cordis.patch.yml': [
      `# ${skillName} bundle patch：只注册 ${args.skill} 一个 skill provider。`,
      '',
      '- insert:',
      `    - id: ${id}-skill-${args.skill}`,
      `      name: "${skillName}"`,
      '',
    ].join('\n'),
    [`skill/skills/${args.skill}/SKILL.md`]: skillDoc(args),
    'skill/README.md': skillReadme(args, skillName),
    'README.md': readme(args, { workbenchName, skillName }),
  }
  return Object.entries(files).map(([file, text]) => ({ file, text }))
}

function workbenchPlugin(args, workbenchName) {
  const { id, title } = args
  return `/**
 * ${workbenchName}——宿主工作台表面入口（内核标准接口 workbench@1）。
 *
 * 这里只声明「我是什么、要哪个内核端口、装配谁」。工具面、描述符面、自检、表面握手
 * （embed.js / visibility.js）、活动台账都由内核适配器经端口 os.workbench 统一装配，
 * 本包不直连 ctx。身份三处一致：domain == app id、mountPath == 清单 rows[0].config.mountPath。
 */
import { createPlugin, workbench } from '@capyclaw/foundation/abi'
import { setup } from './lib/host.mjs'

export const { name, inject, apply } = createPlugin({
  name: ${js(`${id}-workbench-host`)},
  requires: ['os.workbench@^1'],
  implements: [
    workbench({
      id: ${js(`${id}-workbench`)},
      mountPath: ${js(args.mountPath)},
      domain: ${js(id)},
      title: ${js(title)},
      suite: ${js(id)},
      controlMode: 'interface',
      setup,
    }),
  ],
}, import.meta.url)
`
}

function workbenchHost(args) {
  const { id, title } = args
  return `/**
 * workbench@1 的 setup：内核适配器把窄宿主服务包与内核端口传进来，这里只拉起业务。
 *
 * 共用胶水（服务断言 / 前缀冲突 probe / listen rejection 兜底 / 台账 / 逆序释放）在
 * @capyclaw/suite-kit/host 的 setupSuiteWorkbenchHost；本文件只保留 app 自己的差异。
 */
import { setupSuiteWorkbenchHost } from '@capyclaw/suite-kit/host'
import { create${camel(id)}Workbench } from './workbench.mjs'

export const name = ${js(`${id}-workbench`)}

/**
 * @param {{ host: object, os: object, log: object, config: object }} deps
 */
export async function setup({ host, os, log, config = {} }) {
  const handle = setupSuiteWorkbenchHost({ host, os, log }, config, {
    ns: name,
    suite: ${js(id)},
    mountPath: ${js(args.mountPath)},
    title: ${js(title)},
    /* 会话写闸：非 read 工具执行前把调用者会话认领为本套件 domain（plugin-kit 标准写闸，
     * suite-kit 在工具注册到 DSH 之前绑定）；没有 exec（MCP/HTTP 形态）不认领、不报错。 */
    bindSessionMode: true,
    createWorkbench: ({ toolHost, serviceHost, config: merged, mountPath }) => create${camel(id)}Workbench({
      toolHost,
      serviceHost,
      config: { ...(merged || {}), mountPath },
    }),
  })
  if (handle.bail || !handle.workbench) {
    throw new Error(${js(`${id}-workbench：前置条件不满足，工作台未挂载（详见 suite-kit 台账 warn）`)})
  }
  const workbench = handle.workbench

  return {
    registry: workbench.registry,
    url: workbench.app.url,
    editorUrl: workbench.app.url,
    mountPath: handle.mountPath,
    domain: ${js(id)},
    suite: ${js(id)},
    title: ${js(title)},
    controlMode: 'interface',
    dispose: () => handle.release(),
  }
}
`
}

function workbenchRuntime(args) {
  const { id, title } = args
  return `/**
 * 可单测的业务运行时：工具面（registry）+ HTTP 面（service-host app）+ MCP 入口 + 静态 UI。
 * 不碰宿主 ctx——挂载、端口、台账由 @capyclaw/suite-kit/host 与内核 workbench@1 适配器负责。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { httpStatusFor, send } from '@capyclaw/plugin-kit/service/http'
import { attachMcpRoute, createWorkbenchMcp } from '@capyclaw/suite-kit/mcp'
import { ROUTING } from './routing.mjs'
import { create${camel(id)}Capabilities } from './tools.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_UI_DIR = path.join(HERE, '..', 'ui')
const CONTRACT_VERSION = ${js(APP_VERSION)}

/**
 * 必须同步返回 { app, registry }：@capyclaw/suite-kit/host 同步校验这个形状，
 * 随后才由它 await app.listen(...)。需要异步初始化时放进 app 对象的方法里，不要把本函数变成 async。
 * @param {{ toolHost: object, serviceHost: object, config?: { mountPath?: string, version?: string, uiDir?: string } }} deps
 */
export function create${camel(id)}Workbench({ toolHost, serviceHost, config = {} }) {
  if (!toolHost) throw new Error(${js(`[${id}] 缺少 toolHost（宿主注入的共享工具面）`)})
  if (!serviceHost) throw new Error(${js(`[${id}] 缺少 serviceHost（宿主注入的共享 HTTP 服务）`)})
  const mountPath = config.mountPath || ${js(args.mountPath)}
  const version = config.version || ${js(APP_VERSION)}
  const uiDir = config.uiDir || DEFAULT_UI_DIR

  /* 状态快照：HTTP 面、工具面、UI 读的是同一份数据（单一事实来源）。 */
  const snapshot = () => ({ suite: ${js(id)}, mountPath, version, uptimeSeconds: Math.round(process.uptime()) })

  /* 工具面：能力 → 工具表；domain 与路由卡在这里一次交清。 */
  const registry = toolHost.createRegistry(create${camel(id)}Capabilities({ toolHost, snapshot }), { domain: ${js(id)}, routing: ROUTING })

  /* HTTP 面：业务路由统一包一层 guard，错误一律是 { ok:false, code } JSON。 */
  const app = serviceHost.createApp({ id: ${js(`${id}-workbench`)}, title: ${js(title)}, version, contractVersion: CONTRACT_VERSION })
  const guard = (handler) => async (req, res, u) => {
    try {
      await handler(req, res, u)
    } catch (error) {
      const code = error?.code || 'INTERNAL'
      send(req, res, httpStatusFor(code, {}, 502), { ok: false, code, error: error?.message || String(error) })
    }
  }
  app.get('/api/status', guard(async (req, res) => {
    send(req, res, 200, { ok: true, ...snapshot() })
  }))

  /* MCP 入口：AI 经 /mcp 调用上面这张工具表。 */
  const mcpHandler = createWorkbenchMcp({
    toolHost,
    registry,
    name: ${js(`${id}-workbench`)},
    version,
    instructions: {
      title: ${js(title)},
      intro: ${js(`${title}：脚手架生成的最小工作台。`)},
      rules: [${js(`只做本领域的事；状态快照用 ${args.toolPrefix}ping 取。`)}],
    },
  })
  attachMcpRoute(app, mcpHandler, { guard })

  /* 静态 UI 放最后注册：/api/*、/mcp 先注册先命中。
     embed.js 与 visibility.js 由内核呈现面提供（适配器在 setup 之后挂载），UI 目录不要自带同名文件。 */
  app.static('/', uiDir)

  return { app, registry, mountPath, async close() { try { await app.close() } catch { /* 已关闭 */ } } }
}
`
}

function workbenchTools(args) {
  const { id, title, toolPrefix } = args
  return `/**
 * 工具与能力定义：只依赖 tool-host 的定义 API，不碰运行时、不碰 ctx。
 * 约定（docs/APP-STANDARD.md R6）：工具名统一前缀「${toolPrefix}」，与清单 provides.tools 一致；
 * 能力 id 的命名空间就是 app id。加工具 = 在这里 defineTool，并把它挂到某个能力下。
 */
/**
 * @param {{ toolHost: object, snapshot?: () => object }} deps
 */
export function create${camel(id)}Capabilities({ toolHost, snapshot = () => ({}) } = {}) {
  if (!toolHost) throw new Error(${js(`[${id}] 需要 toolHost（宿主注入的共享工具面）`)})
  const { defineTool, defineCapability } = toolHost
  const since = ${js(APP_VERSION)}

  /* 示例工具：照这个形状加自己的工具；用不到就删（删了同步路由卡的 entryTools）。 */
  const ping = defineTool({
    name: ${js(`${toolPrefix}ping`)},
    kind: 'read', // read | write | control
    since,
    description: ${js(`${title}自检：返回工作台状态快照（挂载路径、版本、运行时长）。`)},
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => text(snapshot()),
  })

  return [
    defineCapability({
      id: ${js(`${id}.selfCheck`)},
      title: '自检',
      domain: ${js(id)},
      description: ${js(`${title}的状态快照。`)},
      tools: [ping],
    }),
  ]
}

/** 工具结果：一段文本（对象自动 JSON 化）。失败用 { isError: true } 并带稳定的错误码。 */
export function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], isError: false }
}
`
}

function routingCard(args) {
  return `/**
 * 能力路由卡：未锁定会话的系统提示里渲染成「能力路由表」的一行，让模型知道
 * 「什么话该进这个领域」。规范见 docs/reference/capability-routing.md。
 * 卡随 registry.ROUTING 自动进路由表，domain 随之可被模式锁选中——不需要改底座。
 */
export const ROUTING = {
  title: ${js(args.title)},
  // TODO 用人话写清楚：这个领域管什么（用户会怎么说起它）
  whenToUse: ${js(`TODO：${args.title}负责……；用户说「……」时用它。`)},
  // TODO 用户真实说法，一条一个
  triggers: [${js(`TODO：打开${args.title}`)}],
  entryTools: [${js(`${args.toolPrefix}ping`)}],
  // TODO 明确不适用的事，并指向该去的领域
  notFor: ['TODO：写明不适用项（例如「不是……，那是 browser 领域」）'],
  skill: ${js(args.skill)},
  order: 500,
}
`
}

function pageIndex(args) {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${html(args.title)}</title>
    <script>
      // 被挂在 ${html(args.mountPath)} 这类不带尾斜杠的路径上时，相对地址会解析到上一级目录（白屏）。
      // 在加载样式前补上尾斜杠。
      ;(function () {
        var path = location.pathname
        if (path.endsWith('/') || /\.html?$/i.test(path)) return
        location.replace(path + '/' + location.search + location.hash)
      })()
    </script>
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <main class="panel">
      <h1>${html(args.title)}</h1>
      <p class="hint">状态来自 <code>GET api/status</code>，与工具 <code>${html(args.toolPrefix)}ping</code> 读的是同一份数据。</p>
      <ul id="status" class="status" aria-live="polite"></ul>
      <p class="actions">
        <button id="refresh" type="button">刷新</button>
        <span id="visibility" class="state">可见性：未知</span>
      </p>
    </main>
    <!-- 内核呈现面提供的共享脚本：嵌入握手 + 表面可见性订阅（UI 目录不要自带同名文件）。
         独立进程模式下取不到（404），app.js 会判空。 -->
    <script src="embed.js"></script>
    <script src="visibility.js"></script>
    <script src="app.js"></script>
  </body>
</html>
`
}

function pageApp() {
  return `/* 工作台 UI：无构建、无依赖。只做「渲染面」——数据永远来自 HTTP 面，工具与数据面不受可见性影响。 */
;(function () {
  'use strict'

  var statusEl = document.getElementById('status')
  var stateEl = document.getElementById('visibility')
  var paused = false
  var latest = null

  function clear() {
    while (statusEl.firstChild) statusEl.removeChild(statusEl.firstChild)
  }

  function line(label, value) {
    var item = document.createElement('li')
    var key = document.createElement('b')
    key.textContent = label
    item.appendChild(key)
    item.appendChild(document.createTextNode(' ' + value))
    statusEl.appendChild(item)
  }

  function render(snapshot) {
    latest = snapshot
    if (paused) return // 渲染面已挂起：数据先留着，回前台时再画
    clear()
    Object.keys(snapshot).forEach(function (key) { line(key, String(snapshot[key])) })
  }

  function refresh() {
    return fetch('api/status', { cache: 'no-store' })
      .then(function (res) { return res.json() })
      .then(function (body) {
        if (!body.ok) throw new Error(body.error || body.code || '状态接口返回失败')
        render(body)
      })
      .catch(function (error) {
        latest = null
        if (paused) return
        clear()
        line('错误', error && error.message ? error.message : String(error))
      })
  }

  document.getElementById('refresh').addEventListener('click', refresh)
  refresh()

  /* 表面可见性（表面生命周期标准）：宿主经 postMessage 告知本页是前台 / 后台 / 被隐藏 / 已拆卸。
     四个钩子与清单 surfaceLifecycle 的声明一一对应。 */
  if (window.CapyclawVisibility) {
    window.CapyclawVisibility.attach({
      onVisibility: function (state) { stateEl.textContent = '可见性：' + state },
      suspendRender: function () { paused = true },
      resumeRender: function () { paused = false; if (latest) render(latest) },
      rehydrate: refresh, // 隐藏期间数据可能过期：回前台重新取
    })
  } else {
    stateEl.textContent = '可见性：独立进程模式（无宿主）'
  }
})()
`
}

function pageStyle() {
  return `:root { color-scheme: light dark; font-family: system-ui, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif; }
body { margin: 0; padding: 24px; background: #f5f6f8; color: #1d2129; }
.panel { max-width: 640px; margin: 0 auto; padding: 24px; background: #fff; border-radius: 12px; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.08); }
h1 { margin: 0 0 8px; font-size: 20px; }
.hint { margin: 0 0 16px; color: #646a73; font-size: 13px; }
.status { margin: 0 0 16px; padding: 12px 16px; list-style: none; background: #f7f8fa; border-radius: 8px; font-size: 14px; }
.status li { padding: 2px 0; word-break: break-all; }
.actions { display: flex; gap: 12px; align-items: center; margin: 0; font-size: 13px; }
button { padding: 6px 16px; border: 1px solid #d5d9df; border-radius: 6px; background: #fff; color: inherit; cursor: pointer; }
.state { color: #646a73; }
@media (prefers-color-scheme: dark) {
  body { background: #17181a; color: #e6e8eb; }
  .panel { background: #232426; }
  .hint, .state { color: #9aa0a6; }
  .status { background: #1d1e20; }
  button { background: #2b2c2f; border-color: #3a3b3e; }
}
`
}

function workbenchTest(args) {
  const { id, toolPrefix } = args
  return `/**
 * 工作台契约测试：不起宿主，用真实的 tool-host / service-host 直接拉起业务运行时。
 * 三件事必须同时成立：工具面可调用、HTTP 面可达、内核呈现面脚本可取。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { attachSurface } from '@capyclaw/foundation/workbench/surface'
import { createServiceHost } from '@capyclaw/service-host/src'
import { createToolHost } from '@capyclaw/tool-host/src'
import { create${camel(id)}Workbench } from '../lib/workbench.mjs'
import { ROUTING } from '../lib/routing.mjs'

const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui')

async function start(t, config = {}) {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-${id}-test-'))
  const wb = create${camel(id)}Workbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), config })
  /* 内核路径的硬契约：suite-kit 同步校验返回形状，async 函数会让挂载直接失败。 */
  assert.ok(wb && typeof wb.then !== 'function', 'create${camel(id)}Workbench 必须同步返回 { app, registry }，不能是 async')
  const listening = await wb.app.listen({ port: 0, hostDir })
  t.after(async () => {
    await wb.close()
    try { fs.rmSync(hostDir, { recursive: true, force: true }) } catch { /* 删不掉不影响测试结论 */ }
  })
  return { wb, url: listening.url }
}

test('工具面：工具名统一前缀，示例工具返回状态快照', async (t) => {
  const { wb } = await start(t)
  assert.ok(wb.registry.TOOLS.length > 0)
  for (const tool of wb.registry.TOOLS) assert.match(tool.name, /^${toolPrefix}/)
  const result = wb.registry.TOOL_IMPL[${js(`${toolPrefix}ping`)}]({})
  assert.equal(result.isError, false)
  const snapshot = JSON.parse(result.content[0].text)
  assert.equal(snapshot.suite, ${js(id)})
  assert.equal(snapshot.mountPath, wb.mountPath)
})

test('路由卡：入口工具必须真实存在，技能名就是 app id', async (t) => {
  const { wb } = await start(t)
  assert.deepEqual(ROUTING.entryTools.filter((name) => !wb.registry.TOOL_IMPL[name]), [])
  assert.equal(ROUTING.skill, ${js(args.skill)})
})

test('HTTP 面：/api/status、静态首页、/mcp 在同一个服务上', async (t) => {
  const { url } = await start(t)
  const status = await (await fetch(url + '/api/status')).json()
  assert.equal(status.ok, true)
  assert.equal(status.suite, ${js(id)})
  const page = await fetch(url + '/')
  assert.equal(page.status, 200)
  assert.match(await page.text(), /<title>/)
  const init = await fetch(url + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'contract-test', version: '0' } } }),
  })
  assert.equal(init.status, 200)
})

test('内核呈现面：embed.js / visibility.js 由内核提供，UI 目录不自带', async (t) => {
  const { wb, url } = await start(t)
  /* 内核 workbench@1 适配器在 setup 之后挂呈现面；这里直接用它的底层助手做同一动作。 */
  attachSurface(wb.app, { suite: ${js(id)}, embedPath: wb.mountPath })
  for (const name of ['embed.js', 'visibility.js']) {
    const res = await fetch(url + '/' + name)
    assert.equal(res.status, 200)
    assert.equal(fs.existsSync(path.join(UI_DIR, name)), false, 'UI 目录不要自带 ' + name + '，用内核呈现面提供的')
  }
  assert.match(await (await fetch(url + '/visibility.js')).text(), /CapyclawVisibility/)
})
`
}

function skillPlugin(args, skillName) {
  return `/**
 * ${skillName}：只注册一个 skill provider（内核标准接口 os.skills@1）。
 */
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: ${js(`${args.id}-skill-${args.skill}`)},
  requires: ['os.skills@^1'],
  implements: [
    skillProvider({
      name: ${js(`dsh-${args.skill}-${args.skill}`)},
      skill: ${js(`./skills/${args.skill}`)},
      note: () => '',
    }),
  ],
}, import.meta.url)
`
}

function skillDoc(args) {
  return `---
name: ${args.skill}
description: ${args.title}：TODO 一句话说清它能做什么、用户会怎么说起它。
whenToUse: TODO 用户要……时用它。不用于……（写明该去的领域）。
---

# ${args.title}

> 这一页是给模型看的操作手册：写清楚有哪些工具（${args.toolPrefix}*）、每个工具什么时候用、结果怎么读、边界在哪。

## 工具

- ${args.toolPrefix}ping —— 自检：返回工作台状态快照。

## 边界

- TODO
`
}

function skillReadme(args, skillName) {
  return `# ${skillName}

${args.title}的技能包：只注册 \`${args.skill}\` 一个 skill provider，正文在 \`skills/${args.skill}/SKILL.md\`。

- 改正文：直接改 SKILL.md（frontmatter 的 name 必须与目录名、清单 provides.skills 一致）。
- 再加技能：skills/ 下加目录，在本包 plugin.mjs 的 implements 里多注册一个 skillProvider，并在套件清单的 provides.skills 里登记。
- 依赖宿主能力：在清单里把 requires 写清楚，不要在技能里绕过工具面直接调 HTTP。
`
}

function readme(args, { workbenchName, skillName }) {
  return `# ${args.title}（${args.id}）

由 \`node tooling/build/app-scaffold.mjs\` 生成的 direct app 骨架：一个 app = 一个可安装套件，底座（tool-host / service-host / foundation / suite-kit / plugin-kit）按名引用、随拼装展开，本目录不拷贝、不复述底座。

## 结构

\`\`\`text
capyclaw.app.json        app 声明（id = 目录名；surface = 唯一的 runtime 成员）
dsh-suite.json           套件清单：成员、能力供需、挂载路径、surfaceLifecycle 声明
cordis.patch.yml         由清单 compose 出的成员编排（改清单后 npm run suite:compose）
workbench/               表面（${workbenchName}，内核标准接口 workbench@1）
  plugin.mjs               声明：要 os.workbench 端口、装配 setup
  lib/host.mjs             setup：交给 suite-kit 的宿主胶水，只保留本 app 的差异
  lib/workbench.mjs        可单测的运行时：工具面 + HTTP 面 + MCP 入口 + 静态 UI
  lib/tools.mjs            工具与能力定义（工具名统一前缀 ${args.toolPrefix}）
  lib/routing.mjs          能力路由卡（模型据此判断「什么话进这个领域」）
  ui/                      无构建的静态页；embed.js / visibility.js 用内核呈现面提供的，不自带
  test/                    不起宿主的契约测试
skill/                   技能包（${skillName}），正文在 skills/${args.skill}/SKILL.md
\`\`\`

## 接下来

1. 把 \`${args.id}.surfaceLifecycle\` 的承诺兑现：ui/app.js 已经接了内核的 visibility.js；渲染变复杂后，仍然只在渲染面响应可见性，工具与数据面保持在线。
2. 补文案：lib/routing.mjs 与 skill/skills/${args.skill}/SKILL.md 里标了 TODO 的地方。
3. 加工具：在 lib/tools.mjs 里 defineTool 并挂到能力下；路由卡的 entryTools 同步。
4. 登记测试：把 \`npm --prefix layers/l3-suites/${args.id}/workbench test\` 加进根 package.json 的 test:all（check:test-manifest 会核对，漏了 CI 就不跑这个 app 的测试）。
5. 七面自检：\`node tooling/build/check-workbench-conformance.mjs ${args.id}\` 按路由 / 原生工具 / 路由卡 / HTTP / MCP / 描述符 / 释放七面核对装配后的工作台（契约测试 \`scripts/test/workbench-conformance.test.mjs\` 用的是同一个探针）。
6. 自检与拼装：\`npm run check:apps\` → \`npm run assemble -- --app ${args.id}\` → \`node tooling/build/assemble-app.mjs --check --app ${args.id}\`。

## 常用命令

\`\`\`bash
npm test                         # = npm --prefix workbench test（不起宿主的契约测试）
npm run suite:validate           # 清单合不合 schema
npm run suite:compose            # 由清单重新生成 cordis.patch.yml
\`\`\`

规范全文：docs/APP-STANDARD.md；路由卡：docs/reference/capability-routing.md；表面可见性：docs/SURFACE-LIFECYCLE-STANDARD.md。
`
}

/**
 * 生成到磁盘。@param 与返回见下方。
 * @param {object} args 已通过 validateArgs 的参数
 * @param {{ apps?: object[], force?: boolean, versions?: object }} [options]
 * @returns {{ dir: string, files: string[] }}
 */
export function scaffoldApp(args, { apps = APPS, force = false, versions = null } = {}) {
  const errors = [...validateArgs(args), ...findConflicts({ ...args, force }, { apps })]
  if (errors.length) throw new Error(errors.join('\n'))
  const rendered = renderApp(args, { versions: versions || baseVersions() })
  const dir = path.resolve(args.out || DEFAULT_OUT_ROOT, args.id)
  fs.mkdirSync(dir, { recursive: true })
  for (const { file, text } of rendered) {
    const target = path.join(dir, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, text)
  }
  return { dir, files: rendered.map((item) => item.file) }
}

/** 命令行入口：返回退出码（0 成功 / 1 失败 / 2 用法错误），不直接 exit，便于测试。 */
export function runCli(argv, { stdout = console.log, stderr = console.error } = {}) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    stderr(`${error.message}\n\n${HELP}`)
    return 2
  }
  if (args.help) { stdout(HELP); return 0 }
  const usage = validateArgs(args)
  if (usage.length) {
    for (const error of usage) stderr(`✗ ${error}`)
    stderr(`\n${HELP}`)
    return 2
  }
  const conflicts = findConflicts(args)
  if (conflicts.length) {
    stderr(`✗ 脚手架没有生成任何文件：\n`)
    for (const error of conflicts) stderr(`  - ${error}`)
    return 1
  }
  let result
  try {
    result = scaffoldApp(args, { force: args.force })
  } catch (error) {
    stderr(`✗ 脚手架失败：${error.message}`)
    return 1
  }
  const shown = toPosix(path.relative(process.cwd(), result.dir)) || result.dir
  stdout(`✓ 已生成 ${result.files.length} 个文件 → ${shown}
下一步：补 lib/routing.mjs 与 SKILL.md 里标了 TODO 的文案 → 把 npm --prefix layers/l3-suites/${args.id}/workbench test 加进根 test:all → node tooling/build/check-workbench-conformance.mjs ${args.id} 看七面自检 → npm run check:apps → npm run assemble -- --app ${args.id}
说明见 ${shown}/README.md`)
  return 0
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) process.exitCode = runCli(process.argv.slice(2))
