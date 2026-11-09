/**
 * 三个项目（PPT / Canvas / Browser）的唯一清单。
 *
 * build-all（并行构建）、e2e L1（构建漂移 / suite 校验 / 组合预览）、
 * check-suite-drift（suite 元数据对账）都从这里取，不再各写一份 ppt/canvas/browser。
 * 新增项目：加一条记录 + 建 projects/<id>/ 目录，其余脚本无需改动。
 *
 * 布局约定（一个项目一个文件夹）：
 *   projects/<id>/src/            项目自己的代码
 *   projects/<id>/build/          项目自己的构建期代码
 *   projects/<id>/artifacts/      构建产物（contract/、plugin/）
 * 共享构建流水线在仓根 build/，公共插件与 kit 在 packages/。
 */
export const BRIDGES = [
  {
    id: 'ppt',
    dir: 'ppt',
    suite: 'capyclaw-ppt-suite',
    /* suite 必须引用的公共插件：ppt 消费 service-host/tool-host/asset-service/editor-host；
     * canvas/browser 不经 components 组合公共插件（公共代码走 build 时 shared 快照）。 */
    requiredPublicPackages: ['capyclaw-service-host', 'capyclaw-tool-host', 'capyclaw-asset-service', 'capyclaw-editor-host'],
  },
  { id: 'canvas', dir: 'canvas', suite: 'capyclaw-canvas-suite', requiredPublicPackages: [] },
  { id: 'browser', dir: 'browser', suite: 'capyclaw-browser-suite', requiredPublicPackages: [] },
]

/** 相对仓库根的项目目录。 */
export function bridgeDir(id) {
  const bridge = BRIDGES.find((item) => item.id === id)
  if (!bridge) throw new Error(`未知 bridge: ${id}`)
  return `A/projects/${bridge.dir}`
}

/** 项目构建产物根（相对仓库根）。 */
export function bridgeArtifactsDir(id) {
  return `${bridgeDir(id)}/artifacts`
}
