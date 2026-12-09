/**
 * 构建：源码 + 资产 → plugin/ 下的 2 个可安装包。
 *
 *   artifacts/plugin/capyclaw-wall-workbench/   运行时（relay + 选择器页 + /claim，零 MCP 工具）
 *   artifacts/plugin/capyclaw-wall-suite/       组合入口（workbench + 公共基建 components）
 *
 * 用法：node build/build-plugin.mjs [--check]
 *
 * 流水线实现在 build/bridge-build.mjs 的 runBridgeBuild（各 bridge 共用）；
 * 本文件只保留展示墙侧差异配置。展示墙是最精简的工作台实例：无编辑器打包、
 * 无技能包、无 MCP 工具面；embedded-host.mjs 与 lib/host.mjs 都由流水线的宿主模板生成
 * （host.layout = 'service' + hasTools: false：零工具的服务类工作台）。
 * 产物目录不允许手写文件（白名单闸）。
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runBridgeBuild } from '../../../../tooling/build/bridge-build.mjs'
import { sharedRequiredFiles } from '../../../../tooling/build/sync-shared.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = resolve(HERE, '..')
const WORKBENCH = resolve(ROOT, 'artifacts', 'plugin', 'capyclaw-wall-workbench')
const SUITE_PKG = resolve(ROOT, 'artifacts', 'plugin', 'capyclaw-wall-suite')

const COPIES = [
  ['src/mcp/tools.mjs', 'server/tools.mjs'],
  ['src/mcp/contract.mjs', 'server/contract.mjs'],
]

const required = [
  [WORKBENCH, ['package.json', 'README.md', 'capabilities.json', 'plugin.mjs', 'server/workbench-framework.mjs',
    'lib/host.mjs', 'server/embedded-host.mjs',
    'server/relay.mjs', 'server/constants.mjs', 'server/tools.mjs', 'server/contract.mjs',
    'server/infra/http.mjs', 'server/infra/tuning.mjs',
    /* shared 快照由 build/supply.manifest.json 的 publicShared 派生，勿手抄。 */
    ...sharedRequiredFiles(),
    'server/routes/workbench.mjs', 'server/routes/claim.mjs',
    'server/tools/index.mjs', 'server/tools/capabilities/index.mjs',
    'ui/index.html', 'ui/app.js', 'ui/style.css',
    'contract/wall-contract.json']],
  [SUITE_PKG, ['package.json', 'README.md', 'dsh-suite.json', 'services.json', 'composition.lock.json', 'cordis.patch.yml', 'lib/index.mjs', 'contract/wall-contract.json']],
]

await runBridgeBuild({
  root: ROOT,
  config: {
    ns: 'wall',
    nsLabel: 'Wall',
    /* 工作台形态：workbench@1 标准接口（不是 raw@1）。展示墙零工具，但仍是
     * 一个工作台：入口 plugin.mjs 声明工作台 id/domain，业务启动在宿主模板生成的
     * server/embedded-host.mjs 的 setup，面装配由内核适配器完成。 */
    workbenchAbi: 'workbench',
    /* 展示墙是桥，但不提供文档模型（它是选择器，不是编辑器）。 */
    bridge: { model: null },
    /* 表面可见性生命周期声明（标准 §6，阶段3）：展示墙是静态选择页，无编辑器、
     * 无工具、无渲染循环可挂起——四钩子为平凡实现：onVisibility 由 src/ui/app.js
     * 内联 visibility 订阅器收信号并存状态 + 回 ack（宿主靠 ack 判半挂起），
     * suspendRender/resumeRender/rehydrate 无渲染面可操作（平凡满足）。
     * headlessObservation:true——零工具，观察天然不依赖 UI。协议真源
     * layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs，由 bridge-build 注入清单
     * capability + surfaceLifecycle 块（两处口径必须一致）。 */
    surfaceLifecycle: {
      hooks: ['onVisibility', 'suspendRender', 'resumeRender', 'rehydrate'],
      headlessObservation: true,
    },
    /* 空态兜底标记：注册行 config.idleDefault=true → 会话没绑定模式时，
     * 主区舞台摆这扇选择器；真实模式一旦认领就让位（portal-hud 单一真源）。 */
    idleDefault: true,
    /* suite 包的版本源（bump 只改这一处；包外壳与清单都由它派生）。 */
    suiteVersion: '0.1.6',
    contractFile: 'wall-contract.json',
    contractCapabilitiesSource: 'raw',
    workbenchDir: 'capyclaw-wall-workbench',
    suiteDir: 'capyclaw-wall-suite',
    /* 宿主模板：service 形态（与 browser 共用一份）。展示墙零工具（hasTools: false → 空注册表），
     * 不碰 toolHost / assets / 引擎配置 / exec；标题与日志称呼沿用展示墙过去的说法。 */
    host: {
      pkgName: '@capyclaw/wall-workbench',
      ns: 'wall',
      layout: 'service',
      envHome: 'WALL_BRIDGE_HOME',
      homeDefault: '.dsh-wall-bridge',
      hasTools: false,
      titleDefault: '展示墙',
      logNoun: '墙',
      pageLogLabel: '展示墙',
    },
    workbench: {
      pkgName: '@capyclaw/wall-workbench',
      envHome: 'WALL_BRIDGE_HOME',
      description: '展示墙工作台运行时：主区空态选择器（列出已注册工作台类型，点选显式认领会话模式）。零工具、零引擎、零文档模型。',
      license: 'MIT',
      meta: {
        title: '展示墙工作台运行时',
        description: '主区空态选择器：会话未绑定模式时列出已注册的工作台类型，点选即显式认领会话模式（挂在 dsh 的 /capyclaw/wall，路由与端口由基建决定）',
      },
      files: ['plugin.mjs', 'lib/', 'server/', 'ui/', '!server/.relay-instance.lock', 'contract/', 'README.md'],
      dependencies: {},
      workspaceDeps: ['@capyclaw/plugin-kit', '@capyclaw/foundation', '@capyclaw/service-host', '@capyclaw/tool-host', '@capyclaw/asset-service', '@capyclaw/suite-kit'],
      requires: { capabilities: { 'os.workbench': '^1.0.0' } },
    },
    suite: {
      name: 'capyclaw-wall-suite',
      title: '展示墙工作台套件',
      description: '主区空态选择器（挂在 dsh 的 /capyclaw/wall，路由与端口由基建决定）：会话未绑定模式时列出已注册的工作台类型，点选即显式认领会话模式；零工具零技能。公共基建（os / toolHost / serviceHost / assets / serviceBroker）由 @capyclaw/core 统一提供，需同一 profile 启用它。',
      license: 'MIT',
      components: ['capyclaw-service-host', 'capyclaw-tool-host', 'capyclaw-asset-service'],
      support: [
        { name: '@capyclaw/plugin-kit', role: 'support' },
        { name: '@capyclaw/foundation', role: 'runtime' },
        { name: '@capyclaw/service-broker', role: 'runtime' },
      ],
      services: ['workbench'],
    },
    skillPackages: [],
    copies: COPIES,
    /* 选择器页是业务静态资产，源码住在 src/ 下，构建整目录同步进产物。 */
    copyDirs: [['src/ui', 'ui']],
    /* 宿主收进模板后，旧的有界日志模块不再随包发布：清掉历史产物里的孤儿副本。 */
    legacyDirs: ['server/activate-log.mjs'],
    kitInfra: ['http', 'tuning'],
    required,
  },
})