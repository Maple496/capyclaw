# capyclaw-ppt-editor（PPT 编辑器静态资产）

DeepSeek Harness 插件：PPTist 实时编辑器的**纯静态资产包**。它与运行时
`@capyclaw/ppt-workbench` 拆包分发：工作台负责桥 / 存储 / 32 个 `ppt_*` 工具
（headless 也能完整工作），本包只负责「浏览器里那扇实时编辑界面」。
**普通用户请装 `@capyclaw/ppt-suite`**（同时获得运行时 + 编辑器 + skills）。

## 包里有什么

| 文件 | 说明 |
|------|------|
| `index.html` | 页面壳（版本化脚本地址绕缓存；依赖尾斜杠 URL） |
| `app.js` | 桥客户端：自动连接 / 长轮询 / 应用指令 / 回执 / 镜像 / 自截图 / 稿件面板 |
| `ppt-full-app.js` | PPTist 运行时（打补丁版，AGPL） |
| `heartbeat-worker.js` | 心跳 worker（真源在 `@capyclaw/plugin-kit`，构建期拷入） |
| `contract/ppt-contract.json` | 契约快照：与运行时做契约 major 对账用 |
| `lib/index.mjs` | 定位模块：`export const editorDir`（资产在包根），无其它逻辑 |

本包**没有 cordis 行、不占端口、不注册工具**：它是 suite 的 `role: 'ui'` 成员，
由运行时在启动时解析并挂到同一前缀下（`/capyclaw/ppt/`）。

## 运行时如何找到它

`@capyclaw/ppt-workbench` 的 `server/editor-assets.mjs` 按序解析：

1. 显式 override（`PPT_EDITOR_DIR` 环境变量，开发调试用）；
2. `require.resolve('@capyclaw/ppt-editor/package.json')`——npm 平铺与
   suite 嵌套（bundledDependencies）两种布局都命中 sibling；
3. 开发态 artifacts 同级目录（`capyclaw-ppt-editor`）；
4. profile 扫描（`$DSH_HOME/profiles/*/node_modules/@capyclaw/…`）。

命中后做两道闸：**资产齐全**（四个文件都在）+ **契约锁步**（契约快照 major ==
工作台 `CONTRACT_VERSION` major）。**不要求包版本相等**——本包是 UI 线，独立
semver（版本源是构建配置 `editorPackage.version`，`bump @capyclaw/ppt-editor`
单独升），与运行时的兼容判定只认契约，不认包版本。任一闸不过 → 降级 headless
并 warn；找不到包 → headless（合法形态，不 warn）。

## headless 语义

- 没装本包：稿件 / 工具 / 导入导出 / 审计 / 离线截图全部照常，只是没有实时界面；
  `ppt_capabilities` 报 `editorAvailable: false` 且不报编辑器地址，
  需要实时编辑的工具直接报「未安装 @capyclaw/ppt-editor」，不盲等。
- 装了但契约不配套（major 漂移）：宁可不挂——半套界面比没有界面更难诊断。
  修法永远是重装配套 suite，不要手动混契约 major。包版本不同但契约 major
  相同是合法的（UI 线独立发版）。

## 部署约束（改资产前必读）

- 编辑器必须与桥**同挂载前缀同源**：客户端按 `location.pathname` 推 API 基址。
- `ppt-full-app.js` 与 `heartbeat-worker.js` 必须与 `index.html` 同目录
  （动态 script / worker 都按相对地址取）。
- 升级 `app.js` 要同步改 `index.html` 的版本化 script 地址（`app-v*.js`）与
  运行时 `EDITOR_FILES` 映射，否则浏览器拿缓存旧壳。
- 源码在上游 `layers/l3-suites/ppt/src/editor/`（构建期 esbuild 打包）；
  **不要手改包内产物**，改上游后重跑 `npm run build`。

## 黑白两态（UI 主题，v9 内核起）

内核（WORKS-3756 v9，引擎 26a57248）提供编辑器 chrome 的亮/暗两态——只改
顶栏/侧栏/工具栏/弹窗等界面外壳，**幻灯片内容不受影响**。接口四通道同线：

- JS API：`PptApp.setUiTheme('light'|'dark')` / `getUiTheme()` /
  `on('uitheme-change', d => d.mode)` / `mount(el, { uiTheme })`；
- 容器协议：父页 `iframe.contentWindow.postMessage({ type: 'fw:theme', mode }, '*')`
  （内核只认 `source === window.parent`）；嵌入装载时内核向父页发
  `{ type: 'theme-query' }` 补拉当前态——**回应它是父页（宿主门户）的责任**；
- URL 参数：`?uiTheme=dark|light`（内核装载时应用，宿主初值解析也认它）；
- 内核右下角自带悬浮切换钮（放映态自动隐藏）。

宿主接线（`src/editor/main.js` + `index.html` + `manuscript-panel.js`）：

- 宿主权威：内核不持久化，初值由宿主每次装载决定——`?uiTheme=` >
  localStorage（键 `capyclaw-ppt-ui-theme`）> `light`；经 `mount(el, { uiTheme })`
  下发，装载即设 `html[data-theme]` 防暗色白闪。
- 所有来源（悬浮钮 / 父页 `fw:theme` / URL）都汇到 `uitheme-change`，宿主只
  同步顶栏切换钮文案 + 持久化，不与内核抢状态；顶栏 `data-act="theme"` 按钮
  调 `setUiTheme` 翻转。
- 宿主 chrome（顶栏/输入框/遮罩/稿件面板）按 `html[data-theme="dark"]` 换色，
  色板与内核暗色一致（#1e2126 底 / #252930 面 / #2a2f36 钮 / #3a4046 框 /
  #dcdde1 字）；`meta[name=theme-color]` 由内核同步。
- 升级内核时注意：主题 API 是 v9 新增，旧内核无 `setUiTheme`（宿主已做守卫）。

## 许可

AGPL-3.0-or-later。编辑器运行时基于 [PPTist](https://github.com/pipipi-pikachu/PPTist)
（AGPL-3.0），详见 `THIRD_PARTY_NOTICES.md`。