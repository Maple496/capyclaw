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
//   会话与窗口   session-keeper, session-tabs, window-kit, portal-hud,
//                capyclaw-suite (capyclaw-workbench), conductor-suite (conductor-workbench + router)
//   公共基建     core — the SINGLE declaration point for foundation/tool-host/service-host/
//                asset-service/service-broker/editor-host; those providers run because core
//                declares them, so they are NOT pinned individually (avoids duplicate rows).
//   其他         wall-suite (wall-workbench), work-store, caption-map, publisher, skin-clean
//   上下文压缩   billion-context (DSH compression gateway)
// @capyclaw/capyclaw itself is omitted: it is the installer already present in the profile.
export const MANIFEST = {
  schemaVersion: 1,
  name: 'CapyClaw running environment',
  dsh: {},
  bundles: [],
  packages: [
    { name: 'billion-context', spec: 'billion-context@0.1.216', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/core', spec: '@capyclaw/core@0.1.17', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/browser-suite', spec: '@capyclaw/browser-suite@0.2.39', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/ppt-suite', spec: '@capyclaw/ppt-suite@2.5.70', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/canvas-suite', spec: '@capyclaw/canvas-suite@0.3.43', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/rsp-suite', spec: '@capyclaw/rsp-suite@0.1.0', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/capyclaw-suite', spec: '@capyclaw/capyclaw-suite@0.1.1', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/conductor-suite', spec: '@capyclaw/conductor-suite@0.1.0', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/session-keeper', spec: '@capyclaw/session-keeper@0.7.0', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/session-tabs', spec: '@capyclaw/session-tabs@0.9.2', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/window-kit', spec: '@capyclaw/window-kit@0.1.1', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/portal-hud', spec: '@capyclaw/portal-hud@0.4.3', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/wall-suite', spec: '@capyclaw/wall-suite@0.1.1', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/work-store', spec: '@capyclaw/work-store@0.3.2', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/caption-map', spec: '@capyclaw/caption-map@0.4.2', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/publisher', spec: '@capyclaw/publisher@0.1.6', platforms: ['windows','macos','linux'], required: false },
    { name: '@capyclaw/skin-clean', spec: '@capyclaw/skin-clean@0.2.2', platforms: ['windows','macos','linux'], required: false },
  ],
}