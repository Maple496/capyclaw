/**
 * @capyclaw/caption-map-macos · 浏览器半（已弃用 · 空操作垫片）
 *
 * 自 @capyclaw/caption-map 0.4.0 起，macOS 适配已并入主包（单一真源）：主包在
 * darwin 上自带「标题栏壳」effect，把宿主归一成 windows-titlebar 形态（设
 * data-windows-titlebar + 40px 高度变量 + 注入零宽假菜单栏），于是区域映射 /
 * 预留栏位 / 固定侧栏 / 聊天停靠四条 effect 两平台共用同一套代码。本包不再做
 * 任何页面改动——只保留一个合法的空模块，让仍装着本包的旧 profile 平滑过渡：
 *   · 不与主包争抢 darwin 标题栏所有权（不会双重 owner / 双重几何映射）；
 *   · 装载协议照常成立（window.__ModuleLoader__.load），apply 为空操作、返回空 disposer。
 *
 * 请改装 / 启用 @capyclaw/caption-map（≥0.4.0）获得完整 macOS 体验；本包可停用。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/caption-map-macos',
  factory: function (require) {
    return {
      name: 'caption-map-macos',
      /* 空操作：不注册任何 effect、不改 DOM、不设 owner。darwin 由主包接管。 */
      apply: function () { return function () {} },
    }
  },
})