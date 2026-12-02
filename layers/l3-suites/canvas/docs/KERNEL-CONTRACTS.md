# Canvas 内核契约与构建坑（勿凭印象改）

> 来源：2026-11-07 用真实浏览器 E2E 逐条验证 + 在 `others/canvas-editor-source`
> 内核源码里核对。改动工具层或升级内核前先读这一页；每条都对应一次真实故障。

## 1. 行模型：换行只认 `\n`，元素边界不换行

- `main` 里的元素**不会**因为边界而换行；行只由 `value` 里的 `\n` 决定。
- `title` 也不自带起行。所以每个块结束都要补一个 `{value:'\n'}`，
  否则标题会接在上一段末尾（`……一致。一、结构与内容`）。
- 实现：`core/blocks.js` 的 `blocksToElements`。

## 2. 段落属性是文档数据，不是选区命令

- 对齐：元素上的 `rowFlex`（`left|center|right|justify`），随文档持久化；
  导出 HTML 也要映射成 `text-align`（`core/html.js`）。
- **没有段落属性的相邻文本 run 会被内核合并成一个段落**：想单独居中某一段，
  每段都必须带 `rowFlex`（默认写 `left` 就是这个原因）。
- 行距：元素上的 `rowMargin`（数字倍数），同样是数据。
- 列表：内核原生 `{type:'list', listType:'ul'|'ol', listStyle:'disc'|'decimal',
  listId, valueList:[{value:'\n项'}]}`；连续条目共用一个 `listId` 才连续编号。
- **选区类命令（`setRange`/`bold`/`rowFlex`/`list`/`rowMargin`/表格结构…）在
  MCP 侧不可用**：没有光标/选区，实测要么报错要么静默不生效。`canvas_exec`
  会直接拒绝并给出替代工具（`canvas_style` / `canvas_table`）。

## 3. `paperSize` 收的是像素数值，不是页名

`CommandAdapt.paperSize(width: number, height: number)`。传 `'A4'` 会让尺寸变成
NaN，**整页停止渲染**（内容还在模型里）。`canvas_page_setup` 用 `PAPER` 表把
页名换算成像素后再下发。

## 4. 元素 id 与序列化白名单

- 内核 `IElement` 有 `id`，但 `zipElementList` 经 `EDITOR_ELEMENT_ZIP_ATTR`
  白名单过滤——`id` 原本不在白名单里，往返一次就丢。
- 已在内核真源仓补 `'id'`（提交 `38161b1a`）。升级上游时若该行被覆盖，
  `updateById` 会退化成只能按 `index` 定位（工具仍可用，但会提示）。
- 因为 id 不是所有历史文档都有，`canvas_element.updateById` 以 `index`
  （`canvas_read doc` 的 main 下标）为首选定位。

## 5. 版本号只有三处真源

| 位置 | 控制什么 |
|---|---|
| `layers/l3-suites/canvas/src/mcp/contract.mjs` 的 `PACKAGE_VERSION` | workbench 版本（`canvas_capabilities.packageVersion`） |
| `layers/l3-suites/canvas/build/build-plugin.mjs` 的 `suiteVersion` | 套件包版本 |
| 同文件 `SKILL_PACKAGES[].version` | 4 个 skill 包版本 |

改了能力就升这三处；否则安装器会按版本判定「套件未变」。

## 6. 安装漂移：dist 新 ≠ 你在跑新的

- 安装器把套件铺成 `dsh-drop-plugins/<时间戳>/`，profile 用软链指向它：
  `~/.dsh/profiles/<profile>/node_modules/@capyclaw/canvas-suite`。
- 同一个 drop 里**有两套目录名**：`@capyclaw/canvas-workbench` 与
  `@capyclaw/capyclaw-canvas-workbench`；宿主解析前者。只更新后者会造成
  「版本对了但行为还是旧的」。
- 用 `npm run check:install` 一条命令核对：套件版本 / workbench 版本 /
  内核资产 md5 / 新能力标记，与刚构建的产物逐项对比。

## 7. 构建期产物健康闸

- `writeRuntimeAsset` 支持 `requiredMarkers`：内核资产必须包含
  `CanvasApp`/`mount(`/`unmount`/`isMounted`/`getCatalog`/`setPaperSize`，
  否则构建直接失败（防止选错或过期的资产被静默打进产物）。
- 这条闸来自真实事故：drop 里的内核资产与源码构建不一致，肉眼无法发现。

## 8. 验收方式

- 单元/集成：`node layers/l3-suites/canvas/test/*.test.mjs`（relay 用假编辑器）。
- 端到端：`.tmp-e2e/` 下的 Playwright 脚本在隔离 relay 上跑真实 Chromium，
  截图 + 读镜像双确认（`final.mjs` / `align-tool.mjs` / `engine-check.mjs`）。
