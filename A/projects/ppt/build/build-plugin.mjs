/**
 * 构建：源码 + 资产 → plugin/ 下的 10 个可安装包。
 *
 *   artifacts/plugin/capyclaw-ppt-workbench/   运行时（relay + editor + MCP 工具）
 *   artifacts/plugin/capyclaw-ppt-skill-NAME/  8 个单 skill provider 包
 *   artifacts/plugin/capyclaw-ppt-suite/       组合入口（workbench + 8 个 skill 包）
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

import { runBridgeBuild } from '../../../build/bridge-build.mjs'
import { sharedRequiredFiles } from '../../../build/sync-shared.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = resolve(HERE, '..')
const WORKBENCH = resolve(ROOT, 'artifacts', 'plugin', 'capyclaw-ppt-workbench')
const SUITE_PKG = resolve(ROOT, 'artifacts', 'plugin', 'capyclaw-ppt-suite')
/* skill 包：npm 发布名是 @capyclaw/ppt-skill-*（与 dsh-suite.json rows 一致），
 * 磁盘目录名 = 包名去 scope（capyclaw-ppt-skill-*，与 skills-service 的 dev 扫描一致）。
 * version：同版本内容变化必须 bump（npm 禁止同版本重发，drift 闸在 publish dry-run 拦截）；
 * narrative 的 2.2.1/2.2.2/2.2.3 均已被 npm 占用，当前 2.2.4。 */
const SKILL_PACKAGES = [
  { slug: 'ppt', skill: 'ppt', name: '@capyclaw/ppt-skill-ppt', dir: 'capyclaw-ppt-skill-ppt', version: '2.3.1', title: 'PPT 路由', description: 'PPT 总入口：按意图路由到执行、成稿、审美、审计、研究技能。' },
  { slug: 'narrative', skill: 'pptmaster-narrative', name: '@capyclaw/ppt-skill-narrative', dir: 'capyclaw-ppt-skill-narrative', version: '2.3.1', title: 'PPT 叙事', description: 'SCQA、金字塔、一页一观点、deck_brief。' },
  { slug: 'design', skill: 'pptmaster-design', name: '@capyclaw/ppt-skill-design', dir: 'capyclaw-ppt-skill-design', version: '2.3.1', title: 'PPT 审美', description: 'design token、版式、反 AI slop；只做视觉决策。' },
  { slug: 'api', skill: 'pptist-api', name: '@capyclaw/ppt-skill-api', dir: 'capyclaw-ppt-skill-api', version: '2.3.1', title: 'PPT 工具手册', description: 'PPTist 工具契约、参数、状态、撤销。' },
  { slug: 'authoring', skill: 'pptist-authoring', name: '@capyclaw/ppt-skill-authoring', dir: 'capyclaw-ppt-skill-authoring', version: '2.3.1', title: 'PPT 成稿', description: 'deck_brief → clean 简洁版式成稿。' },
  { slug: 'editing', skill: 'pptist-editing', name: '@capyclaw/ppt-skill-editing', dir: 'capyclaw-ppt-skill-editing', version: '2.3.1', title: 'PPT 纯执行', description: '指哪打哪的修改执行器：每步落盘、不审美、不审计、不回头验证。' },
  { slug: 'visual-check', skill: 'pptist-visual-check', name: '@capyclaw/ppt-skill-visual-check', dir: 'capyclaw-ppt-skill-visual-check', version: '2.3.1', title: 'PPT 审计', description: '只读审计与按需截图，报告 pass/blocking；不改稿。' },
  { slug: 'research', skill: 'pptist-research', name: '@capyclaw/ppt-skill-research', dir: 'capyclaw-ppt-skill-research', version: '2.3.1', title: 'PPT 研究', description: '外部资料、数据、配图研究，产出分析卡。' },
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
const SUITE_VERSION = '2.5.60'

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
  /* PPT 侧 heartbeat 从本 bridge 的 src 拷（与 canvas 从 kit 拷不同源）。 */
  ['src/editor/heartbeat-worker.js', 'editor/heartbeat-worker.js'],
  ['src/editor/index.html', 'editor/index.html'],
]

const required = [
  [WORKBENCH, ['package.json', 'README.md', 'capabilities.json', 'plugin.mjs', 'server/embedded-host.mjs', 'server/workbench-framework.mjs', 'lib/host.mjs',
    'server/relay.mjs', 'server/constants.mjs', 'server/http-utils.mjs', 'server/tuning.mjs', 'server/store.mjs', 'server/contract.mjs',
    'server/validate.mjs', 'server/audit.mjs', 'server/ppt-shim.mjs', 'server/infra/http.mjs', 'server/infra/tuning.mjs', 'server/infra/util/fs-lock.mjs', 'server/infra/store/blob-store.mjs', 'server/infra/workspace/manager.mjs', 'server/infra/runtime/context.mjs',
    /* shared 快照由 build/supply.manifest.json 的 publicShared 派生，勿手抄。 */
    ...sharedRequiredFiles(),
    'server/routes/assets.mjs', 'server/routes/bridge.mjs', 'server/routes/editor.mjs', 'server/routes/mcp.mjs',
    'server/runtime/recovery.mjs', 'server/runtime/watch.mjs',
    'server/store/index.mjs', 'server/store/doc.mjs', 'server/store/sanitize.mjs', 'server/store/lease.mjs', 'server/store/checkpoints.mjs', 'server/store/journal.mjs', 'server/store/backends/file-backend.mjs',
    'server/mcp/handler.mjs', 'server/mcp/dispatch.mjs', 'server/mcp/instructions.mjs',
    'server/tools/index.mjs', 'server/tools/kernel/define.mjs', 'server/tools/kernel/registry.mjs', 'server/tools/kernel/ports.mjs', 'server/tools/capabilities/index.mjs', 'server/tools/domains/index.mjs',
    'core/ops.js', 'core/ops/index.js', 'core/color.js', 'core/text.js', 'core/audit.js', 'core/deck-layout.js',
    'editor/index.html', 'contract/ppt-contract.json']],
  [SUITE_PKG, ['package.json', 'README.md', 'dsh-suite.json', 'services.json', 'composition.lock.json', 'cordis.patch.yml', 'lib/index.mjs', 'contract/ppt-contract.json']],
]

await runBridgeBuild({
  root: ROOT,
  config: {
    ns: 'ppt',
    nsLabel: 'PPT',
    /* 不声明端口：embedded 形态挂宿主路由，standalone（仅开发）由 OS 分配。
     * 端口一旦写进产物，业务/文档/用户就会被这个数字绑住。 */
    /* 声明式弹窗：服务就绪那一刻由基建开一扇置顶小窗（实现见 @capyclaw/portal）。
     * workbench 只负责提供页面，窗口归基建，业务侧零窗口代码。 */
    window: { title: 'PPT 工作台', width: 820, height: 940, anchor: 'right' },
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
    },
    /* 包外壳声明（B 段据此生成 package.json / plugin.mjs）。 */
    workbench: {
      pkgName: '@capyclaw/ppt-workbench',
      envHome: 'PPT_BRIDGE_HOME',
      description: 'PPT 工作台运行时：32 个 ppt_* MCP 工具（导入/导出 PPTX + 图表/表格/公式/形状/线条/备注 + 契约探测）+ 本机实时 PPTist 编辑器。',
      license: 'AGPL-3.0-or-later',
      meta: {
        title: 'PPT 工作台运行时',
        description: 'AI 生成/编辑 PPT：32 个 ppt_* 工具 + 浏览器实时编辑器（挂在 dsh 的 /capyclaw/ppt，端口由 dsh 决定）',
      },
      files: ['plugin.mjs', 'lib/', 'server/', 'core/', '!server/.relay-instance.lock', 'editor/', 'contract/', 'README.md', 'THIRD_PARTY_NOTICES.md'],
      dependencies: { pptxgenjs: '^3.12.0' },
      workspaceDeps: ['@capyclaw/plugin-kit', '@capyclaw/document-workbench', '@capyclaw/foundation', '@capyclaw/service-host', '@capyclaw/tool-host', '@capyclaw/asset-service', '@capyclaw/editor-host'],
      requires: { capabilities: { 'os.proc': '^1.0.0' } },
      /* 非 MIT 的许可与第三方声明是 A 段手写资产，放项目根，构建只做拷贝。 */
      copy: { 'LICENSE.agpl': 'LICENSE', 'THIRD_PARTY_NOTICES.md': 'THIRD_PARTY_NOTICES.md' },
      editorHost: true,
    },
    suite: {
      name: 'capyclaw-ppt-suite',
      title: 'PPT 工作台套件',
      description: 'PPT 工作台套件：workbench + 8 个独立 skill 包 + 文档工作台框架 + 底层 kit + 服务中间件（broker）与技能服务；公共基建（os / toolHost / serviceHost / assets / serviceBroker / editorHost）由 @capyclaw/core 统一提供，需同一 profile 启用它。',
      license: 'MIT',
      components: ['capyclaw-service-host', 'capyclaw-tool-host', 'capyclaw-asset-service', 'capyclaw-editor-host'],
      support: [
        { name: '@capyclaw/plugin-kit', role: 'support' },
        { name: '@capyclaw/foundation', role: 'runtime' },
        { name: '@capyclaw/document-workbench', role: 'support' },
        { name: '@capyclaw/service-broker', role: 'runtime' },
        { name: '@capyclaw/skills-service', role: 'runtime', provides: { services: ['dsh-skills'], ports: [39321], capabilities: { 'skills.http': '1.0.0' } } },
      ],
      services: ['workbench', 'skills'],
    },
    skillPackages: SKILL_PACKAGES,
    copies: COPIES,
    kitInfra: ['http', 'tuning', 'fsLock', 'blobStore', 'workspace', 'runtimeContext'],
    syncCoreDir: true,
    legacyDirs: ['server/tools-deps'],
    editor: {
      assetPath: ASSET,
      dest: 'editor/ppt-full-app.js',
      missingLabel: '缺少 PPTist 资产',
      /* 产物健康闸：资产必须暴露这些 API，选错/过期的内核直接构建失败。 */
      requiredMarkers: ['PptApp', 'mount(', 'unmount', 'isMounted'],
    },
    toolContractSkills: ['ppt', 'pptist-api'],
    required,
  },
})

