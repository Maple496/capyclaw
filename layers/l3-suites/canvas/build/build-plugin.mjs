/**
 * 构建：源码 + 资产 → plugin/ 下的 6 个可安装包。
 *
 *   artifacts/plugin/capyclaw-canvas-workbench/   运行时（relay + editor + canvas_* MCP 工具）
 *   artifacts/plugin/capyclaw-canvas-skill-NAME/  4 个单 skill provider 包
 *   artifacts/plugin/capyclaw-canvas-suite/       组合入口（workbench + 4 个 skill 包）
 *
 * 用法：node build/build-plugin.mjs [--check]
 *
 * 流水线实现在 build/bridge-build.mjs 的 runBridgeBuild（三 bridge 共用）；
 * 本文件只保留 Canvas 侧差异声明。产物目录里不允许手写文件（白名单闸）。
 *
 * 包内手写文件（server/{relay,store,contract-snapshots}.mjs、server/routes/*、
 * editor/index.html、skills 源）不在拷贝范围；lib/host.mjs 由公共模板生成。
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runBridgeBuild } from '../../../../tooling/build/bridge-build.mjs'
import { sharedRequiredFiles } from '../../../../tooling/build/sync-shared.mjs'
import { TOOL_SEMANTICS } from './tool-semantics.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = resolve(HERE, '..')
const WORKBENCH = resolve(ROOT, 'artifacts', 'plugin', 'capyclaw-canvas-workbench')
const SUITE_PKG = resolve(ROOT, 'artifacts', 'plugin', 'capyclaw-canvas-suite')
const ASSET = resolve(process.env.CANVAS_ASSET || resolve(ROOT, 'assets', 'canvas-full-app.js'))

/* skill 包：npm 发布名是 @capyclaw/canvas-skill-*（与 dsh-suite.json rows 一致），
 * 磁盘目录名 = 包名去 scope（capyclaw-canvas-skill-*）。 */
const SKILL_PACKAGES = [
  { slug: 'canvas', skill: 'canvas', name: '@capyclaw/canvas-skill-canvas', dir: 'capyclaw-canvas-skill-canvas', version: '0.3.9', title: 'Canvas 路由', description: 'Canvas 总入口：按意图路由到成稿、执行、API 手册技能。' },
  { slug: 'api', skill: 'canvasist-api', name: '@capyclaw/canvas-skill-api', dir: 'capyclaw-canvas-skill-api', version: '0.3.9', title: 'Canvas 工具手册', description: 'canvas_* 工具契约、参数、命令白名单、撤销与页面命令。' },
  { slug: 'authoring', skill: 'canvasist-authoring', name: '@capyclaw/canvas-skill-authoring', dir: 'capyclaw-canvas-skill-authoring', version: '0.3.9', title: 'Canvas 成稿', description: '结构设计 → 块级写作 → 一次成稿 → 精修。' },
  { slug: 'editing', skill: 'canvasist-editing', name: '@capyclaw/canvas-skill-editing', dir: 'capyclaw-canvas-skill-editing', version: '0.3.9', title: 'Canvas 纯执行', description: '指哪打哪的修改执行器：每步落盘、不审美、不审计、不回头验证。' },
]

const COPIES = [
  ['src/mcp/tools.mjs', 'server/tools.mjs'],
  ['src/mcp/bridge-client.mjs', 'server/bridge-client.mjs'],
  ['src/mcp/contract.mjs', 'server/contract.mjs'],
  ['src/server/tuning.mjs', 'server/tuning.mjs'],
  ['src/editor/index.html', 'editor/index.html'],
]

const required = [
  [WORKBENCH, ['package.json', 'README.md', 'capabilities.json', 'plugin.mjs', 'server/embedded-host.mjs', 'server/workbench-framework.mjs', 'lib/host.mjs',
    'server/relay.mjs', 'server/constants.mjs', 'server/http-utils.mjs', 'server/tuning.mjs', 'server/store.mjs',
    'server/contract.mjs', 'server/contract-snapshots.mjs', 'server/infra/http.mjs', 'server/infra/tuning.mjs', 'server/infra/util/fs-lock.mjs', 'server/infra/store/blob-store.mjs', 'server/infra/workspace/manager.mjs', 'server/infra/runtime/context.mjs',
    /* shared 快照由 build/supply.manifest.json 的 publicShared 派生，勿手抄。 */
    ...sharedRequiredFiles(),
    'server/routes/assets.mjs', 'server/routes/bridge.mjs', 'server/routes/editor.mjs', 'server/routes/mcp.mjs', 'server/routes/export.mjs', 'server/routes/view.mjs',
    'server/store/index.mjs', 'server/store/doc.mjs', 'server/store/sanitize.mjs', 'server/store/backends/file-backend.mjs',
    'server/mcp/handler.mjs', 'server/mcp/instructions.mjs',
    'server/tools/index.mjs', 'server/tools/kernel/define.mjs', 'server/tools/kernel/registry.mjs', 'server/tools/kernel/ports.mjs', 'server/tools/capabilities/index.mjs', 'server/tools/domains/mirror.mjs',
    'core/blocks.js', 'core/doc.js', 'core/commands.js', 'core/audit.js', 'core/html.js',
    'editor/index.html', 'contract/canvas-contract.json']],
  [SUITE_PKG, ['package.json', 'README.md', 'dsh-suite.json', 'services.json', 'composition.lock.json', 'cordis.patch.yml', 'lib/index.mjs', 'contract/canvas-contract.json']],
]

await runBridgeBuild({
  root: ROOT,
  config: {
    ns: 'canvas',
    nsLabel: 'Canvas',
    /* 工作台形态：workbench@1 标准接口（不是 raw@1）。一次 setup 声明业务启动，
     * 工具面/描述符/自检/表面握手/台账由内核适配器统一装配；入口插件声明在
     * 生成的 plugin.mjs，宿主 server/embedded-host.mjs 只导出 setup/activate。 */
    workbenchAbi: 'workbench',
    /* 不声明端口：embedded 形态挂宿主路由，standalone（仅开发）由 OS 分配。
     * 端口一旦写进产物，业务/文档/用户就会被这个数字绑住。 */
    /* 窗口/舞台是基建能力（@capyclaw/portal-hud 主区舞台），业务侧零窗口代码、
     * 也不声明窗口几何：工作台就绪只把编辑地址记进活动台账（recordActivity），
     * 开不开窗由舞台的内容闸与链接拦截决定。 */
    /* suite 包的版本源（bump 只改这一处；包外壳与清单都由它派生）。 */
    suiteVersion: '0.3.54',
    contractFile: 'canvas-contract.json',
    contractTitle: 'Canvas Workbench',
    contractCapabilitiesSource: 'raw',
    providerPrefix: 'dsh-canvas',
    noteSkipExpr: "skillName === 'canvas'",
    noteExpr: "'契约：Canvas Workbench ' + version + '。动作前先调用 canvas_capabilities；工具缺失或 major 不一致时停止，并提示用户安装/升级 @capyclaw/canvas-suite。'",
    workbenchDir: 'capyclaw-canvas-workbench',
    suiteDir: 'capyclaw-canvas-suite',
    mcp: { id: 'mcp-canvas', serverName: 'canvas' },
    host: {
      pkgName: '@capyclaw/canvas-workbench',
      ns: 'canvas',
      journalFile: 'canvas-journal.jsonl',
      envHome: 'CANVAS_BRIDGE_HOME',
      homeDefault: '.dsh-canvas-bridge',
      /* M5 checkpoint 形状投影：内核 WorkspaceBackend 只产通用信封，canvas 的业务字段
       * 由 server/store/shape.mjs 的 projectCanvasCheckpoint 叠加（构造期 project）。
       * 形状模块随 src/server/store/ 逐字拷入产物；standalone relay.mjs 已自行接好。 */
      checkpointProject: { from: './store/shape.mjs', name: 'projectCanvasCheckpoint' },
      /* 工具语义字典（宿主 semanticsFor 的真源）：build/tool-semantics.mjs，模板按它渲染。 */
      toolSemantics: TOOL_SEMANTICS,
    },
    workbench: {
      pkgName: '@capyclaw/canvas-workbench',
      envHome: 'CANVAS_BRIDGE_HOME',
      description: 'Canvas 文档工作台运行时：22 个 canvas_* MCP 工具（块级写作/表格/样式/页面/检查点/命令透传/审计/导出）+ 本机实时 Canvas 编辑器（编辑器权威桥）。',
      license: 'MIT',
      meta: {
        title: 'Canvas 文档工作台运行时',
        description: 'AI 生成/编辑长文档：22 个 canvas_* 工具 + 浏览器实时编辑器（挂在 dsh 的 /capyclaw/canvas，端口由 dsh 决定）',
      },
      files: ['plugin.mjs', 'lib/', 'server/', 'core/', '!server/.relay-instance.lock', 'editor/', 'contract/', 'README.md'],
      workspaceDeps: ['@capyclaw/plugin-kit', '@capyclaw/document-workbench', '@capyclaw/foundation', '@capyclaw/service-host', '@capyclaw/tool-host', '@capyclaw/asset-service', '@capyclaw/editor-host', '@capyclaw/suite-kit'],
      /* playwright-core：影子显示器（无头 Chromium）的可选自动化驱动。
       * 运行时动态 import + fail-safe：解析不到包或 Chromium 二进制时自动禁用，
       * 工具退回离线渲染。二进制复用本机 ms-playwright 缓存。 */
      dependencies: { 'playwright-core': '^1.60.0' },
      requires: { capabilities: { 'os.proc': '^1.0.0', 'os.workbench': '^1.0.0', 'os.exec': '^1.0.0' } },
      editorHost: true,
    },
    /* 表面可见性生命周期声明（标准 §6，阶段3）：四个渲染面钩子均已落地——
     * onVisibility 由 @capyclaw/document-workbench/client 的 visibility 订阅器提供，
     * suspendRender/resumeRender 由编辑器渲染看门狗挂起/恢复，rehydrate 由宿主
     * iframe 重载重建。无头观察兜底 = 离线渲染 / 影子截图（playwright-core 可选驱动），
     * 不依赖编辑器 UI。协议真源 layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs，
     * 由 bridge-build 注入清单 capability + surfaceLifecycle 块（两处口径必须一致）。 */
    surfaceLifecycle: {
      hooks: ['onVisibility', 'suspendRender', 'resumeRender', 'rehydrate'],
      headlessObservation: true,
    },
    suite: {
      name: 'capyclaw-canvas-suite',
      title: 'Canvas 文档工作台套件',
      description: 'Canvas 宿主内嵌工作台（编辑器挂 dsh 的 /capyclaw/canvas，路由与端口由基建决定）+ 4 个独立 skill 包 + 文档工作台框架 + 底层 kit + 服务中间件（broker）；公共基建（os / toolHost / serviceHost / assets / serviceBroker / editorHost）由 @capyclaw/core 统一提供，需同一 profile 启用它。',
      license: 'MIT',
      components: ['capyclaw-service-host', 'capyclaw-tool-host', 'capyclaw-asset-service', 'capyclaw-editor-host'],
      support: [
        { name: '@capyclaw/plugin-kit', role: 'support' },
        { name: '@capyclaw/foundation', role: 'runtime' },
        { name: '@capyclaw/document-workbench', role: 'support' },
        { name: '@capyclaw/service-broker', role: 'runtime' },
      ],
      services: ['workbench'],
    },
    skillPackages: SKILL_PACKAGES,
    copies: COPIES,
    kitInfra: ['http', 'tuning', 'fsLock', 'blobStore', 'workspace', 'runtimeContext', 'heartbeatWorker'],
    syncCoreDir: true,
    editor: {
      assetPath: ASSET,
      dest: 'editor/canvas-full-app.js',
      missingLabel: '缺少 canvas 内核资产',
      /* 产物健康闸：资产必须暴露这些 API，选错/过期的内核直接构建失败。 */
      requiredMarkers: ['CanvasApp', 'mount(', 'unmount', 'isMounted', 'getCatalog', 'setPaperSize'],
    },
    toolContractSkills: ['canvasist-api'],
    required,
  },
})

