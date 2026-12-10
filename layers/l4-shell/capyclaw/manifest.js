// Authoritative dependency scope (user-defined). ONLY these bundles are checked, enabled,
// activated, or repaired — nothing outside this list is inspected or brought up.
// Pins are registry latest at ship time; the planner NEVER downgrades a newer installed
// version to an older pin (newer-than-pin is kept), so a stale pin can never fight
// self-updating plugins. Each entry is an installable dsh.bundle; suite members
// (workbenches / skills) are carried inside their suite via bundledDependencies/file deps
// and are NOT listed separately (installing them standalone is redundant and conflict-prone).
//
// Groups:
//   浏览器套件   browser-suite (browser-workbench + browser-skill-browser/api/ops)
//   PPT 工作台   ppt-suite (ppt-workbench + ppt-skill-api/proposal)
//   Canvas 文档  canvas-suite (canvas-workbench + canvas-skill-canvas/api/authoring/editing)
//   远程屏幕 RSP rsp-suite (rsp-workbench + rsp-skill-remote-screen; @local/rsp-agent-win is
//                the controlled-end agent installed separately on the target machine)
//   会话与窗口   session-keeper, session-tabs, window-kit, portal-hud
//                (capyclaw-workbench / capyclaw-file-center are members of @capyclaw/framework)
//   公共基建     core — the SINGLE declaration point for foundation/tool-host/service-host/
//                asset-service/service-broker/editor-host; those providers run because core
//                declares them, so they are NOT pinned individually (avoids duplicate rows).
//   其他         caption-map (REQUIRED: it provides the ctx.captionExtra mount anchor
//                the session tabs hang on)
//   可选         wall-suite, skin-clean — see `optional` below
//   上下文压缩   billion-context (DSH compression gateway)
//
// `optional: true` — DELIBERATELY NOT INSTALLED ON A FRESH PROFILE, but still managed when the
// user already has it (kept, enabled, version-synced; never silently removed). It is not a
// weaker "required: false": `required` only affects display, `optional` also gates the plan, so
// a new install skips it instead of downloading it. Use it for things a user can live without:
//   - wall-suite: ANOTHER empty-state picker. @capyclaw/portal-hud already ships a complete
//     built-in wall (its own wall/index.html + app.js + style.css), and portal-hud prefers an
//     installed idleDefault suite only when one exists. Shipping both means two implementations
//     of the same screen — the built-in one is the single source, so users are not made to
//     download a second one.
//   - skin-clean: CapyClaw branding (otter logo, CapyClaw.com wordmark, window title). Nothing
//     depends on it; a user who wants the branding installs it, everyone else keeps stock DSH UI.
//
// NOT shipped: @capyclaw/publisher. It is the npm publisher for plugin AUTHORS (publisher_*
// tools, drag a packed bundle onto the plugin page) and pulls plugin-validator with it. End
// users never publish a plugin, so installing it for every profile is dead weight — it is
// opt-in: `dsh plugin add @capyclaw/publisher` for the people who actually build plugins.
// capyclaw itself is omitted: it is the installer already present in the profile. This omission
// is deliberate and the wizard must NOT be added as a row: the framework also carries it as a
// member, and the patch system never dedupes ids, so a profile that has both ends up with two
// `capyclaw` rows. Adoption only manages rows that are listed here, so it cannot clean that up —
// the fix belongs on the framework side (stop carrying the wizard), not in this list.
export const MANIFEST = {
  schemaVersion: 1,
  name: 'CapyClaw running environment',
  dsh: {},
  bundles: [],
  packages: [
    { name: 'billion-context', spec: 'billion-context@0.1.219', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/core', spec: '@capyclaw/core@0.1.19', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/browser-suite', spec: '@capyclaw/browser-suite@0.2.51', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/ppt-suite', spec: '@capyclaw/ppt-suite@2.5.82', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/canvas-suite', spec: '@capyclaw/canvas-suite@0.3.54', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/rsp-suite', spec: '@capyclaw/rsp-suite@0.1.8', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/session-keeper', spec: '@capyclaw/session-keeper@0.8.1', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/session-tabs', spec: '@capyclaw/session-tabs@0.10.2', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/window-kit', spec: '@capyclaw/window-kit@0.1.6', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/portal-hud', spec: '@capyclaw/portal-hud@0.5.0', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/wall-suite', spec: '@capyclaw/wall-suite@0.1.6', platforms: ['windows','macos','linux'], required: false, optional: true },
    { name: '@capyclaw/caption-map', spec: '@capyclaw/caption-map@0.4.9', platforms: ['windows','macos','linux'], required: false },
    // 环境框架（2026-12-09 登记，2026-12-10 改为默认安装）：把 core / session-keeper /
    // session-tabs / window-kit / portal-hud / caption-map / skin-clean / chat-slot /
    // delegation-channel / gateway / capyclaw 以及顶栏标签宿主 capyclaw-workbench、文件中心
    // capyclaw-file-center 汇总成一行。框架是唯一能带来两个 workbench 的载体——它们不是独立安装
    // 目标（installBundle 拒绝非 bundle），所以「框架 optional」等于「新机器永远没有顶栏宿主」：
    // 2026-12-10 事故，按清单新装的机器顶栏一直报「⚠ 宿主标签服务未就绪，请重启宿主」。
    // 因此框架现在**默认安装**（不再 optional）。成员行保留：老 profile 里它们是已装条目，
    // 仍然逐个照管；框架成员名单不在本文件重复，规划期用 lib/framework-members.mjs 的生成快照
    // （真源是框架包自己的 dsh.framework.members，`npm run check:framework-members` 钉住漂移）。
    // 规划器据此做两件事：① 框架与本批一起装时，成员行按「即将由框架提供」处理，绝不再装第二份
    // 顶层副本；② 框架缺席但成员已经装了顶层副本（框架之前的老 profile）时，走 ADOPTION
    // 迁移：先装框架，再把被它接管的独立成员行移除（supersededBy 标记），一份不留——顺序是
    // 安装在前、移除在后，同一批里完成，不会出现「两份 tool-host 同时活着」的中间态。老 profile
    // 因此不需要手工卸载成员，也不会永远停在「有成员、没框架、顶栏没有宿主」的状态。
    { name: '@capyclaw/framework', spec: '@capyclaw/framework@0.1.6', platforms: ['windows','macos','linux'], required: false, provider: true },
    { name: '@capyclaw/skin-clean', spec: '@capyclaw/skin-clean@0.2.7', platforms: ['windows','macos','linux'], required: false, optional: true },
    // 已发布但暂时不能自动装（2026-12-09）：mail-suite 0.1.1 在 registry 上，但它依赖的
    // @capyclaw/mail-workbench 还没发布，fresh profile 自动安装会解析失败。等成员发布后把
    // optional 去掉即可。unkernel-suite / demo-suite 目前是 private（registry 查不到），只能由
    // 用户本地 link/套件包带进来；登记它们是为了「已有时照管、不会当残留删掉」，新机器不下载。
    { name: '@capyclaw/mail-suite', spec: '@capyclaw/mail-suite@0.1.1', platforms: ['windows','macos','linux'], required: false, optional: true },
    { name: '@capyclaw/unkernel-suite', spec: '@capyclaw/unkernel-suite@0.1.0', platforms: ['windows','macos','linux'], required: false, optional: true },
    { name: '@capyclaw/demo-suite', spec: '@capyclaw/demo-suite@0.1.0', platforms: ['windows','macos','linux'], required: false, optional: true },
  ],
}
