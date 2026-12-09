/**
 * 构建：源码 + 资产 → plugin/ 下的 5 个可安装包。
 *
 *   artifacts/plugin/capyclaw-ppt-workbench/   运行时（relay + MCP 工具，headless 可用）
 *   artifacts/plugin/capyclaw-ppt-editor/      浏览器界面（PPTist 资产 + 编辑器客户端，可选）
 *   artifacts/plugin/capyclaw-ppt-skill-NAME/  2 个单 skill provider 包
 *   artifacts/plugin/capyclaw-ppt-suite/       组合入口（workbench + editor + 2 个 skill 包）
 *
 * 用法：node build/build-plugin.mjs [--check]
 *
 * 流水线实现在 build/bridge-build.mjs 的 runBridgeBuild（三 bridge 共用）；
 * 本文件只保留 PPT 侧的差异声明：SKILL_PACKAGES 表、COPIES 表、拼接的基建文件
 * （kitInfra）、端口与包外壳声明（workbench / suite）、契约与资产路径、sanity 清单。
 *
 * 产物目录里**不允许**出现手写文件：package.json / plugin.mjs / cordis.patch.yml /
 * dsh-suite.json / services.json 全部由流水线生成（产物白名单闸会拦下任何漏网的手写件）。
 * 手写源只在这里（A 段）与本项目根目录（README*.md、LICENSE.agpl、THIRD_PARTY_NOTICES.md）。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runBridgeBuild } from '../../../../tooling/build/bridge-build.mjs'
import { sharedRequiredFiles } from '../../../../tooling/build/sync-shared.mjs'
import { TOOL_SEMANTICS } from './tool-semantics.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = resolve(HERE, '..')
const WORKBENCH = resolve(ROOT, 'artifacts', 'plugin', 'capyclaw-ppt-workbench')
const EDITOR_PKG = resolve(ROOT, 'artifacts', 'plugin', 'capyclaw-ppt-editor')
const SUITE_PKG = resolve(ROOT, 'artifacts', 'plugin', 'capyclaw-ppt-suite')
/* skill 包：npm 发布名是 @capyclaw/ppt-skill-*（与 dsh-suite.json rows 一致），
 * 磁盘目录名 = 包名去 scope（capyclaw-ppt-skill-*，与 skills-service 的 dev 扫描一致）。
 * version：同版本内容变化必须 bump（npm 禁止同版本重发，drift 闸在 publish dry-run 拦截）。
 * 2026-11 合并：原 8 个技能（路由/叙事/审美/成稿/执行/审计/研究/工具）收敛为 2 个——
 * pptist-api（工具/稿件/检查手册）+ pptmaster-proposal（叙事+设计+证据）。操作规则已进
 * MCP instructions 与工具描述，判断型方法论才保留为按需技能。 */
const SKILL_PACKAGES = [
  { slug: 'api', skill: 'pptist-api', name: '@capyclaw/ppt-skill-api', dir: 'capyclaw-ppt-skill-api', version: '2.3.10', title: 'PPT 工具手册', description: 'PPTist 工具契约、稿件语法、容量、检查审计口径、错误处理。' },
  { slug: 'proposal', skill: 'pptmaster-proposal', name: '@capyclaw/ppt-skill-proposal', dir: 'capyclaw-ppt-skill-proposal', version: '2.4.6', title: 'PPT 方案架构', description: '叙事（SCQA/金字塔/一页一观点）+ 设计基线（单一强调色/反 AI slop）+ 证据分析卡。' },
]
const ASSET = resolve(process.env.PPT_ASSET || resolve(ROOT, 'assets', 'ppt-full-app.js'))

/* ---------------------------------------------------------------------------
 * 版本号的单一真源检查（2026-11-10 事故的护栏）
 *
 * ppt 的版本号落在三个地方，必须一起动：
 *   1. 本文件下面的 `SUITE_VERSION`（suite 包 / 清单 / 契约快照都由它派生）
 *   2. `src/mcp/contract.mjs` 的 `PACKAGE_VERSION`（workbench 包外壳）
 *   3. `package.json` 的 `version`（npm 包外壳；scripts/test/single-source 也在盯）
 *
 * 事故经过：手改了 1、2 却漏了 3 → 全仓 single-source 测试变红 → 另一个会话为了
 * 修它 `git checkout` 了这个文件，把同一文件里没提交的其它改动一起吃掉。
 * 结论：**不要手改**，用 bump 工具（一次改三处）；构建前再断言一次，
 * 让「漏改」在 build 阶段就炸，而不是等别人去 checkout。
 * ------------------------------------------------------------------------- */
const SUITE_VERSION = '2.5.82'

function assertVersionSingleSource() {
  const readText = (rel) => readFileSync(resolve(ROOT, rel), 'utf8')
  const contractVersion = /export const PACKAGE_VERSION = '([^']+)'/.exec(readText('src/mcp/contract.mjs'))?.[1]
  const pkgVersion = JSON.parse(readText('package.json')).version
  const drift = []
  if (contractVersion !== SUITE_VERSION) drift.push(`src/mcp/contract.mjs PACKAGE_VERSION=${contractVersion}`)
  if (pkgVersion !== SUITE_VERSION) drift.push(`package.json version=${pkgVersion}`)
  if (!drift.length) return
  throw new Error(
    `版本号不一致（build-plugin.mjs suiteVersion=${SUITE_VERSION}；${drift.join('、')}）。\n`
    + '不要手改三处：跑一次\n'
    + `  node scripts/release/bump.mjs @capyclaw/ppt-workbench --set ${SUITE_VERSION} --write\n`
    + '然后再 npm run build。',
  )
}
assertVersionSingleSource()

const COPIES = [
  ['src/mcp/tools.mjs', 'server/tools.mjs'],
  ['src/mcp/bridge-client.mjs', 'server/bridge-client.mjs'],
  ['src/mcp/deck-layout.mjs', 'server/deck-layout.mjs'],
  ['src/mcp/contract.mjs', 'server/contract.mjs'],
  ['src/server/validate.mjs', 'server/validate.mjs'],
  ['src/server/audit.mjs', 'server/audit.mjs'],
  ['src/server/ppt-shim.mjs', 'server/ppt-shim.mjs'],
  ['src/server/tuning.mjs', 'server/tuning.mjs'],
]

const required = [
  [WORKBENCH, ['package.json', 'README.md', 'capabilities.json', 'plugin.mjs', 'server/embedded-host.mjs', 'server/workbench-framework.mjs', 'lib/host.mjs',
    'server/relay.mjs', 'server/constants.mjs', 'server/http-utils.mjs', 'server/tuning.mjs', 'server/store.mjs', 'server/contract.mjs', 'server/editor-assets.mjs',
    'server/validate.mjs', 'server/audit.mjs', 'server/ppt-shim.mjs', 'server/infra/http.mjs', 'server/infra/tuning.mjs', 'server/infra/util/fs-lock.mjs', 'server/infra/store/blob-store.mjs', 'server/infra/workspace/manager.mjs', 'server/infra/runtime/context.mjs',
    /* shared 快照由 build/supply.manifest.json 的 publicShared 派生，勿手抄。 */
    ...sharedRequiredFiles(),
    'server/routes/assets.mjs', 'server/routes/bridge.mjs', 'server/routes/editor.mjs', 'server/routes/mcp.mjs',
    'server/runtime/recovery.mjs', 'server/runtime/watch.mjs',
    'server/store/index.mjs', 'server/store/doc.mjs', 'server/store/sanitize.mjs', 'server/store/lease.mjs', 'server/store/checkpoints.mjs', 'server/store/journal.mjs', 'server/store/backends/file-backend.mjs',
    'server/mcp/handler.mjs', 'server/mcp/dispatch.mjs', 'server/mcp/instructions.mjs',
    'server/tools/index.mjs', 'server/tools/kernel/define.mjs', 'server/tools/kernel/registry.mjs', 'server/tools/kernel/ports.mjs', 'server/tools/capabilities/index.mjs', 'server/tools/domains/index.mjs',
    'core/ops.js', 'core/ops/index.js', 'core/color.js', 'core/text.js', 'core/audit.js', 'core/deck-layout.js',
    'contract/ppt-contract.json']],
  [EDITOR_PKG, ['package.json', 'README.md', 'lib/index.mjs', 'index.html', 'app.js', 'heartbeat-worker.js', 'ppt-full-app.js', 'contract/ppt-contract.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md']],
  [SUITE_PKG, ['package.json', 'README.md', 'dsh-suite.json', 'services.json', 'composition.lock.json', 'cordis.patch.yml', 'lib/index.mjs', 'contract/ppt-contract.json']],
]

await runBridgeBuild({
  root: ROOT,
  config: {
    ns: 'ppt',
    nsLabel: 'PPT',
    /* 工作台形态：workbench@1 标准接口（不是 raw@1）。一次 setup 声明业务启动，
     * 工具面/描述符/自检/表面握手/台账由内核适配器统一装配；入口插件声明在
     * 生成的 plugin.mjs，宿主 server/embedded-host.mjs 只导出 setup/activate。 */
    workbenchAbi: 'workbench',
    /* 不声明端口：embedded 形态挂宿主路由，standalone（仅开发）由 OS 分配。
     * 端口一旦写进产物，业务/文档/用户就会被这个数字绑住。 */
    /* 窗口/舞台是基建能力（@capyclaw/portal-hud 主区舞台），业务侧零窗口代码、
     * 也不声明窗口几何：工作台就绪只把编辑地址记进活动台账（recordActivity），
     * 开不开窗由舞台的内容闸与链接拦截决定。 */
    /* suite 包的版本源：**只改 SUITE_VERSION 这一处**（上面已断言它与
     * contract.mjs / package.json 一致；改版本请用 scripts/release/bump.mjs）。 */
    suiteVersion: SUITE_VERSION,
    contractFile: 'ppt-contract.json',
    contractTitle: 'PPTist Workbench',
    contractCapabilitiesSource: 'registry',
    providerPrefix: 'dsh-ppt',
    noteSkipExpr: "String(skillName || '').startsWith('pptmaster-')",
    noteExpr: "'契约：PPTist Workbench ' + version + '。动作前先调用 ppt_capabilities；工具缺失或 major 不一致时停止，并提示用户安装/升级 @capyclaw/ppt-suite。'",
    workbenchDir: 'capyclaw-ppt-workbench',
    suiteDir: 'capyclaw-ppt-suite',
    mcp: { id: 'mcp-ppt', serverName: 'ppt' },
    host: {
      pkgName: '@capyclaw/ppt-workbench',
      ns: 'ppt',
      journalFile: 'ppt-journal.jsonl',
      envHome: 'PPT_BRIDGE_HOME',
      homeDefault: '.dsh-ppt-bridge',
      /* M5 checkpoint 形状投影：内核 WorkspaceBackend 只产通用信封，PPT 的 slides
       * 业务字段由 server/store/shape.mjs 的 projectPptCheckpoint 叠加（构造期 project）。
       * 形状模块随 src/server/store/ 逐字拷入产物；standalone relay.mjs 已自行接好。 */
      checkpointProject: { from: './store/shape.mjs', name: 'projectPptCheckpoint' },
      /* 工具语义字典（宿主 semanticsFor 的真源）：build/tool-semantics.mjs，模板按它渲染。 */
      toolSemantics: TOOL_SEMANTICS,
    },
    /* 包外壳声明（B 段据此生成 package.json / plugin.mjs）。 */
    workbench: {
      pkgName: '@capyclaw/ppt-workbench',
      envHome: 'PPT_BRIDGE_HOME',
      description: 'PPT 工作台运行时（headless 可用）：32 个 ppt_* MCP 工具（导入/导出 PPTX + 图表/表格/公式/形状/线条/备注 + 契约探测）；浏览器实时编辑器由可选成员包 @capyclaw/ppt-editor 提供。',
      license: 'AGPL-3.0-or-later',
      meta: {
        title: 'PPT 工作台运行时',
        description: 'AI 生成/编辑 PPT：32 个 ppt_* 工具（headless 可用）；装上 @capyclaw/ppt-editor 后在 dsh 的 /capyclaw/ppt 提供浏览器实时编辑器',
      },
      files: ['plugin.mjs', 'lib/', 'server/', 'core/', '!server/.relay-instance.lock', 'contract/', 'README.md', 'THIRD_PARTY_NOTICES.md'],
      /* playwright-core：影子显示器（无头 Chromium）的可选自动化驱动。
       * 运行时动态 import + fail-safe：解析不到包或 Chromium 二进制时自动禁用，
       * 工具退回离线渲染，绝不因缺浏览器而报错。二进制复用本机 ms-playwright 缓存。 */
      dependencies: { pptxgenjs: '^3.12.0', 'playwright-core': '^1.60.0' },
      workspaceDeps: ['@capyclaw/plugin-kit', '@capyclaw/document-workbench', '@capyclaw/foundation', '@capyclaw/service-host', '@capyclaw/tool-host', '@capyclaw/asset-service', '@capyclaw/editor-host', '@capyclaw/suite-kit'],
      requires: { capabilities: { 'os.proc': '^1.0.0', 'os.workbench': '^1.0.0', 'os.exec': '^1.0.0' } },
      /* 非 MIT 的许可与第三方声明是 A 段手写资产，放项目根，构建只做拷贝。 */
      copy: { 'LICENSE.agpl': 'LICENSE', 'THIRD_PARTY_NOTICES.md': 'THIRD_PARTY_NOTICES.md' },
      editorHost: true,
    },
    /* 桥声明的 editor 模式（suite 元数据用）：编辑器是可选成员包。
     * 运行时真源在 src/server/relay.mjs 的 declareBridge（两处口径必须一致）。 */
    bridge: { editor: 'optional' },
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
    /* editor 成员包：浏览器界面与运行时拆包——workbench headless 可用，
     * 装上本包才有实时编辑器。UI 线独立 semver（不跟 workbench 锁步）：
     * 兼容判定只认契约 major（ppt.runtime / bridge protocol / doc model），
     * 不认包版本相等。资产在包根，lib/index.mjs 是定位模块；不占 cordis 行。 */
    editorPackage: {
      dir: 'capyclaw-ppt-editor',
      pkgName: '@capyclaw/ppt-editor',
      /* 版本单一真源：UI 线自己的版本号。bump 用
       * `node scripts/release/bump.mjs @capyclaw/ppt-editor patch --write`。 */
      version: '1.1.6',
      description: 'PPT 工作台浏览器界面：PPTist 运行时资产 + 编辑器客户端（可选安装；未装时工作台 headless 运行）。',
      license: 'AGPL-3.0-or-later',
      meta: {
        title: 'PPT 编辑器',
        description: 'PPTist 实时编辑器静态资产，由 @capyclaw/ppt-workbench 挂在 /capyclaw/ppt 前缀伺服',
      },
      files: ['lib/', 'index.html', 'app.js', 'heartbeat-worker.js', 'ppt-full-app.js', 'contract/', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'],
      /* heartbeat-worker.js 的真源在 plugin-kit；发布闸也要求成员包依赖 kit。 */
      workspaceDeps: ['@capyclaw/plugin-kit'],
      readme: 'README.editor.md',
      copy: { 'LICENSE.agpl': 'LICENSE', 'THIRD_PARTY_NOTICES.md': 'THIRD_PARTY_NOTICES.md' },
      copies: [['src/editor/index.html', 'index.html']],
    },
    suite: {
      name: 'capyclaw-ppt-suite',
      title: 'PPT 工作台套件',
      description: 'PPT 工作台套件：workbench + 2 个独立 skill 包 + 文档工作台框架 + 底层 kit + 服务中间件（broker）；公共基建（os / toolHost / serviceHost / assets / serviceBroker / editorHost）由 @capyclaw/core 统一提供，需同一 profile 启用它。',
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
    /* 拆包迁移：旧 workbench/editor/ 目录（UI 已移入 capyclaw-ppt-editor）。 */
    legacyDirs: ['server/tools-deps', 'editor'],
    editor: {
      assetPath: ASSET,
      dest: 'editor/ppt-full-app.js',
      missingLabel: '缺少 PPTist 资产',
      /* 产物健康闸：资产必须暴露这些 API，选错/过期的内核直接构建失败。 */
      requiredMarkers: ['PptApp', 'mount(', 'unmount', 'isMounted'],
    },
    toolContractSkills: ['pptist-api'],
    required,
  },
})

