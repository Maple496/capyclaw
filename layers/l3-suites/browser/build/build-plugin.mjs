/**
 * 构建：源码 + 资产 → plugin/ 下的 5 个可安装包。
 *
 *   artifacts/plugin/capyclaw-browser-workbench/   运行时（relay + 工作台 + browser_* MCP 工具）
 *   artifacts/plugin/capyclaw-browser-skill-NAME/  3 个单 skill provider 包
 *   artifacts/plugin/capyclaw-browser-suite/       组合入口（workbench + 3 个 skill 包）
 *
 * 用法：node build/build-plugin.mjs [--check]
 *
 * 流水线实现在 build/bridge-build.mjs 的 runBridgeBuild（各 bridge 共用）；
 * 本文件只保留 Browser 侧差异配置。Browser 无编辑器打包；embedded-host.mjs 与
 * lib/host.mjs 都由流水线的宿主模板生成（host.layout = 'service'：服务类工作台，只有
 * relay + 工具面，没有文档内核）。产物目录里不允许手写文件（白名单闸）。
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runBridgeBuild } from '../../../../tooling/build/bridge-build.mjs'
import { sharedRequiredFiles } from '../../../../tooling/build/sync-shared.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = resolve(HERE, '..')
const WORKBENCH = resolve(ROOT, 'artifacts', 'plugin', 'capyclaw-browser-workbench')
const SUITE_PKG = resolve(ROOT, 'artifacts', 'plugin', 'capyclaw-browser-suite')

/* skill 包：npm 发布名是 @capyclaw/browser-skill-*（与 dsh-suite.json rows 一致）。
 * 磁盘目录名 = 包名去 scope（capyclaw-browser-skill-*）。 */
const SKILL_PACKAGES = [
  { slug: 'browser', skill: 'browser', name: '@capyclaw/browser-skill-browser', dir: 'capyclaw-browser-skill-browser', version: '0.2.10', title: '浏览器路由', description: '浏览器操控总入口：按意图路由到实操、API 手册技能。' },
  { slug: 'api', skill: 'browser-api', name: '@capyclaw/browser-skill-api', dir: 'capyclaw-browser-skill-api', version: '0.2.10', title: '浏览器工具手册', description: 'browser_* 工具契约、ref 快照语义、登录态与安全边界。' },
  { slug: 'ops', skill: 'browser-ops', name: '@capyclaw/browser-skill-ops', dir: 'capyclaw-browser-skill-ops', version: '0.2.10', title: '网活实操', description: '快照→ref→动作→验证的互联网任务工作流。' },
]

const COPIES = [
  ['src/mcp/tools.mjs', 'server/tools.mjs'],
  ['src/mcp/engine.mjs', 'server/engine.mjs'],
  ['src/mcp/ensure-browser.mjs', 'server/ensure-browser.mjs'],
  ['src/mcp/human.mjs', 'server/human.mjs'],
  ['src/mcp/input.mjs', 'server/input.mjs'],
  ['src/mcp/login-vault.mjs', 'server/login-vault.mjs'],
  ['src/mcp/governor.mjs', 'server/governor.mjs'],
  ['src/mcp/orphans.mjs', 'server/orphans.mjs'],
  ['src/mcp/contract.mjs', 'server/contract.mjs'],
]

const required = [
  [WORKBENCH, ['package.json', 'README.md', 'capabilities.json', 'plugin.mjs', 'server/workbench-framework.mjs',
    'lib/host.mjs', 'server/embedded-host.mjs',
    'server/relay.mjs', 'server/constants.mjs', 'server/http-utils.mjs', 'server/engine.mjs', 'server/ensure-browser.mjs', 'server/human.mjs', 'server/input.mjs', 'server/login-vault.mjs', 'server/governor.mjs', 'server/orphans.mjs', 'server/tools.mjs',
    'server/session-engines.mjs',
    'server/contract.mjs', 'server/contract-snapshots.mjs', 'server/infra/http.mjs', 'server/infra/tuning.mjs',
    /* shared 快照由 build/supply.manifest.json 的 publicShared 派生，勿手抄。 */
    ...sharedRequiredFiles(),
    'server/routes/mcp.mjs', 'server/routes/assets.mjs', 'server/routes/workbench.mjs', 'server/routes/api.mjs',
    'server/mcp/handler.mjs', 'server/mcp/instructions.mjs',
    'server/tools/index.mjs', 'server/tools/kernel/define.mjs', 'server/tools/kernel/registry.mjs', 'server/tools/kernel/ports.mjs', 'server/tools/kernel/output.mjs', 'server/tools/capabilities/index.mjs',
    'ui/index.html', 'ui/app.js', 'ui/style.css',
    'demo/form.html', 'contract/browser-contract.json']],
  [SUITE_PKG, ['package.json', 'README.md', 'dsh-suite.json', 'services.json', 'composition.lock.json', 'cordis.patch.yml', 'lib/index.mjs', 'contract/browser-contract.json']],
]

await runBridgeBuild({
  root: ROOT,
  config: {
    ns: 'browser',
    nsLabel: 'Browser',
    /* 不声明端口：embedded 形态挂宿主路由，standalone（仅开发）由 OS 分配。
     * 端口一旦写进产物，业务/文档/用户就会被这个数字绑住。 */
    /* 窗口/舞台是基建能力（@capyclaw/portal-hud 主区舞台），业务侧零窗口代码、
     * 也不声明窗口几何：工作台就绪只把编辑地址记进活动台账（recordActivity），
     * 开不开窗由舞台的内容闸与链接拦截决定。 */
    /* 浏览器工作台是桥，但不提供文档模型（无稳定元素寻址需求）。 */
    bridge: { model: null },
    /* 表面可见性生命周期声明（标准 §6，阶段3）：四个渲染面钩子均已落地——
     * onVisibility 由 src/ui/app.js 内联 visibility 订阅器提供（无构建、原样拷贝），
     * suspendRender/resumeRender 由渲染循环（状态轮询/SSE 看门狗/兜底截屏）起停，
     * rehydrate 由宿主 iframe 重载重建。无头观察兜底 = Playwright 引擎工具
     * （browser_* 截图/快照不依赖可视化 UI）。协议真源
     * layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs，由 bridge-build 注入清单
     * capability + surfaceLifecycle 块（两处口径必须一致）。 */
    surfaceLifecycle: {
      hooks: ['onVisibility', 'suspendRender', 'resumeRender', 'rehydrate'],
      headlessObservation: true,
    },
    /* suite 包的版本源（bump 只改这一处；包外壳与清单都由它派生）。 */
    suiteVersion: '0.2.51',
    contractFile: 'browser-contract.json',
    contractTitle: 'Browser Workbench',
    contractCapabilitiesSource: 'raw',
    providerPrefix: 'dsh-browser',
    noteSkipExpr: "skillName === 'browser'",
    noteExpr: "'契约：Browser Workbench ' + version + '。动作前先调用 browser_capabilities；工具缺失或 major 不一致时停止，并提示用户安装/升级 @capyclaw/browser-suite。'",
    workbenchDir: 'capyclaw-browser-workbench',
    suiteDir: 'capyclaw-browser-suite',
    mcp: { id: 'mcp-browser', serverName: 'browser' },
    /* 宿主模板：service 形态（browser / wall 共用一份）——不建运行时上下文 / 工作区后端 /
     * journal / 编辑器宿主，只起 relay 并把工具注册表交回内核适配器（日志前缀 browser-workbench）。 */
    host: {
      pkgName: '@capyclaw/browser-workbench',
      ns: 'browser',
      layout: 'service',
      envHome: 'BROWSER_BRIDGE_HOME',
      homeDefault: '.dsh-browser-bridge',
      titleDefault: '浏览器工作台',
    },
    /* 工作台形态：workbench@1 标准接口（不是 raw@1）。
     * 多面装配由内核适配器经 ctx.os.workbench 完成，入口/宿主不再 import 装配库。
     * controlMode 必须显式写：浏览器工作台是 'browser'（词表 interface | browser 的单一真源在
     * foundation abi/control-mode.mjs；缺省是 'interface'）。入口 plugin.mjs 的 workbench({ … })
     * 是唯一声明处，setup 返回值不再重复。 */
    workbenchAbi: { mode: 'workbench', controlMode: 'browser' },
    workbench: {
      pkgName: '@capyclaw/browser-workbench',
      envHome: 'BROWSER_BRIDGE_HOME',
      description: '浏览器操控工作台运行时：18 个 browser_* MCP 工具（导航/快照/点击/填写/按键/下拉/上传/滚动/批量连做/拖拽/标签页/截图）+ Playwright 引擎（有头可见、登录态持久化）+ 可视化工作台。',
      license: 'MIT',
      meta: {
        title: '浏览器操控工作台运行时',
        description: 'AI 直接操控浏览器完成互联网上的点击/打字工作：18 个 browser_* 工具 + 可视化工作台（挂在 dsh 的 /capyclaw/browser，端口由 dsh 决定）',
      },
      files: ['plugin.mjs', 'lib/', 'server/', 'ui/', 'demo/', '!server/.relay-instance.lock', 'contract/', 'README.md'],
      dependencies: { playwright: '^1.64.0' },
      workspaceDeps: ['@capyclaw/plugin-kit', '@capyclaw/foundation', '@capyclaw/service-host', '@capyclaw/tool-host', '@capyclaw/asset-service', '@capyclaw/document-workbench', '@capyclaw/suite-kit'],
      requires: { capabilities: { 'os.proc': '^1.0.0', 'os.workbench': '^1.0.0', 'os.exec': '^1.0.0' } },
    },
    suite: {
      name: 'capyclaw-browser-suite',
      title: '浏览器操控工作台套件',
      description: '浏览器操控宿主内嵌工作台（挂在 dsh 的 /capyclaw/browser，路由与端口由基建决定；Playwright 引擎、有头可见、登录态持久化）+ 3 个独立 skill 包 + 服务中间件（broker）；公共基建（os / toolHost / serviceHost / assets / serviceBroker）由 @capyclaw/core 统一提供，需同一 profile 启用它。',
      license: 'MIT',
      components: ['capyclaw-service-host', 'capyclaw-tool-host', 'capyclaw-asset-service'],
      support: [
        { name: '@capyclaw/plugin-kit', role: 'support' },
        { name: '@capyclaw/foundation', role: 'runtime' },
        { name: '@capyclaw/service-broker', role: 'runtime' },
        { name: '@capyclaw/document-workbench', role: 'support' },
      ],
      services: ['workbench'],
    },
    skillPackages: SKILL_PACKAGES,
    copies: COPIES,
    /* 工作台 UI 与演示页是业务静态资产，源码住在 src/ 下，构建整目录同步进产物。 */
    copyDirs: [['src/ui', 'ui'], ['src/demo', 'demo']],
    /* 宿主收进模板后，旧的有界日志模块不再随包发布：清掉历史产物里的孤儿副本。 */
    legacyDirs: ['server/activate-log.mjs'],
    kitInfra: ['http', 'tuning'],
    toolContractSkills: ['browser-api'],
    required,
  },
})

