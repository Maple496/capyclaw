# @capyclaw/caption-map-macos · 已弃用（空操作垫片）

> **本包已弃用。** macOS 适配自 [`@capyclaw/caption-map`](../capyclaw-caption-map/README.md)
> **0.4.0** 起并入主包，成为**单一真源**的跨平台插件。请改装 / 启用主包
> （`@capyclaw/caption-map` ≥ 0.4.0）获得完整 macOS 体验；本包可停用。

## 为什么弃用

历史上 macOS 没有 Windows 那条注入标题栏，本包曾把同一批控件映射进**侧栏顶部
chrome 带**的一条 strip（窄带方案），与 Windows 版互斥让位、各维护一套几何代码。

自 caption-map 0.4.0 起，主包在 darwin 上自带一个**「标题栏壳」effect**：设
`data-windows-titlebar` + `--dsh-windows-titlebar-height:40px`，并注入一枚零宽假
菜单栏（`data-capyclaw-macos-fake-menu`），把宿主**归一成 windows-titlebar 形态**。
于是区域映射的 `active()` 门控、聊天停靠的 `FILL_SEL`、固定侧栏、预留栏位四条
effect **两平台共用同一套代码**——能兼容的部分单一真源，只有真正不兼容的几何常量
（右侧预留区 win 150 / mac 12、「更多」左偏移 win 12 / mac 80 避开红绿灯）与壳本身
按平台分流。窄带方案随之退役。

## 本包现在做什么

**什么都不做。** 浏览器半 `client/client.js` 是一个合法的空模块：

- 仍按装载协议注册（`window.__ModuleLoader__.load`，id 不变），`apply` 为空操作、
  返回空 disposer；
- 不注册任何 effect、不改 DOM、不设 `window.__CAPYCLAW_CHAT_DOCK_OWNER__`；
- 即便在 darwin 上也空操作——**绝不与主包争抢标题栏所有权**（不会双重 owner /
  双重几何映射）。

保留它的唯一目的：让仍装着本包的旧 profile 平滑过渡，停用 / 卸载均无副作用。

## 迁移

1. 启用 `@capyclaw/caption-map`（≥ 0.4.0）——它在 macOS 上自动接管全部布局；
2. 停用本包（可选）。两者同时在场也安全：本包空操作，主包独占 darwin。

宿主半仍把 `cordis.patch.yml` 的 config 注入成 `__DSH_CAPTION_MAP_MACOS__`（向后兼容：
主包固定侧栏会把它当作 fallback 设定读取），但浏览器半不再消费它。