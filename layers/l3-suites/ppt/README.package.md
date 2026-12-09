# capyclaw-ppt-workbench（PPT 工作台运行时）

DeepSeek Harness 插件：PPT 桥 + 存储 + 工具面（headless 运行时）。**普通用户请装
`@capyclaw/ppt-suite`**；本包是套件里的运行时子包，也可单独安装用于调试或
headless 批量场景（不装编辑器包也能完整改稿/导出）。

- **32 个 `ppt_*` 工具**：导入 PPTX（`ppt_import_pptx`，编辑器原生转换）/ 导出 PPTX（`ppt_export_pptx`，pptxgenjs）/ 图表（`ppt_chart`）/ 表格（`ppt_table`）/ 数学公式（`ppt_formula`）/ 形状库（`ppt_shape`）/ 线条（`ppt_line`）/ 演讲备注（`ppt_notes`）/ 契约探测（`ppt_capabilities`）/ 读 deck / **版面体检（`ppt_inspect`：逐元素字号、行数、溢出、重叠，不需要编辑器）** / **确定性审计（`ppt_audit`）** / 改文字样式 /
  一键换色 / 元素页管理 / 插图（自动压缩+自校验）/ 简洁版式成稿（`ppt_deck`）/ 放映 / 撤销重做 / 截图（可指定单页 1200px）。
- **浏览器实时编辑器（可选成员）**：界面在 `@capyclaw/ppt-editor` 包里，装上后挂在
  dsh 自己的 origin 下（`/capyclaw/ppt/`，同源相对路径）；agent 的每一步修改实时
  出现在页面里，可本地快捷指令、导出 PPTX、放映。**没装就是 headless**：稿件/工具/
  导出照常，`ppt_capabilities` 报 `editorAvailable:false`。
- **同进程桥**：工具在 dsh 宿主进程里，路由前缀 `/capyclaw/ppt`，
  没有独立端口、没有子进程 —— dsh 起它就起，dsh 关它就关。

## 安装

前置：本机装有 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh ≥ 0.2）
与 pnpm（插件安装经 pnpm 拉包）。插件本体**零构建脚本**；运行时依赖只有
`@capyclaw/document-workbench` 与纯 JS 的 `pptxgenjs`（PPTX 导出），安装不会触发
构建脚本审批。

```bash
# 推荐：通过套件安装（同时获得 workbench + editor + skills）
dsh plugin --profile <你的profile> install /path/to/capyclaw-ppt-suite

# 只调试运行时（headless）：单独安装本包
dsh plugin --profile <你的profile> install /path/to/capyclaw-ppt-workbench

# headless + 实时界面：再装编辑器成员（契约 major 须与本包配套；包版本各自独立）
dsh plugin --profile <你的profile> install /path/to/capyclaw-ppt-editor

# 也可以走 Web 界面：侧边栏「插件」页 → 安装 → 填本地路径 / git 地址
```

装好后（无 HMR 的 profile 需重启会话），工具组 `ppt_*` 出现在 agent
工具清单里；装了编辑器包时地址是 `/capyclaw/ppt/`（同源相对路径，与 dsh 同生命周期，
关闭 dsh 即消失）。需要离线调试时再跑 `npm run start:workbench`，那会自起独立 relay，
实际绑定地址由启动日志打印。

## 使用

1. 装了编辑器包时，浏览器打开 **`/capyclaw/ppt/`**（同源相对路径；当前会话有 deck 时主区舞台会自动摆出这一扇，点聊天里的工作台链接也能开进来）
   —— 页面显示即可用（打开即连接，无需任何操作）。headless 形态没有这一步，直接在会话里用工具。
2. 在 dsh 会话里直接说需求，例如：
   - 「用都市蓝调做一套 Q4 销售规划的 PPT，封面写 XXX」
   - 「把背景改成天蓝色」「第 2 页标题换成 X」「加一页介绍 Y」「整体换成深色系」
   - 「插入这张图」（聊天里贴图，用 `ppt_image` 附件通道）
3. agent 的改动实时出现在编辑器页；说「看一下效果」会用 `ppt_screenshot`
   回传全页拼图。
4. 收尾在编辑器页点「导出 PPTX」。

多开标签页时后打开者自动成为活动页（内部租约仲裁，静默切换，无任何提示）。

## 运行时架构（三件）

| 件 | 位置 | 说明 |
|----|------|------|
| 入口声明 | `plugin.mjs` | workbench@1 声明（identity + `setup`），构建期由 `tooling/build/bridge-build.mjs` 生成；`lib/host.mjs` 只是一行转发到它 |
| 业务 setup | `server/embedded-host.mjs` | 模板生成：进程内拉起 relay 并交回工具注册表；路由/工具/台账/表面握手由内核适配器装配 |
| relay 组合根 | `server/relay.mjs` | 只保留 PPT 业务装配；端口/锁/复用/健康/指标/静态由 `@capyclaw/service-host` 提供 |
| 公共插件转发 | `server/shared/*` | 零拷贝转发（`export * from '@capyclaw/...'`）：`service-host` / `tool-host` / `asset-service` / `editor-host`；实现只存在于 npm 依赖 |
| 路由 | `server/routes/*` | assets / mcp / editor 走公共插件；bridge 是 PPT 专属协议 |
| 存储 | `server/store/*` | `doc/lease/sanitize` 是 PPT 业务；journal/checkpoint/file backend 使用 `@capyclaw/document-workbench` 的库代码（store/file-backend），不依赖 `ctx.state` |
| MCP 协议 | `server/mcp/*` | 协议壳/分派来自 `@capyclaw/tool-host`；instructions 只放 PPT 文案 |
| 工具面 | `server/tools/*` | 构建期从 `src/mcp/tools` 拷贝：kernel + domains + 26 个 capability |
| 领域核心 | `core/*` | 构建期从 `src/core` 拷贝：ops 域、color、text、layout、audit |
| 编辑器资产解析 | `server/editor-assets.mjs` | 通用解析器工厂 `createEditorAssetResolver(spec)` + PPT 实例：在可选成员包 `@capyclaw/ppt-editor` 里找静态资产（require 解析/同级/profile 扫描），契约 major 校验（不查包版本相等）；找不到 → headless |

编辑器界面本身（PPTist 运行时 + 桥客户端）在 **`@capyclaw/ppt-editor`** 包里，
本包不再携带 `editor/` 目录。

工具实现（`server/tools.mjs`）由上游工程 `ppt-bridge/src/mcp/` 构建期拷贝——
**不要手改包内拷贝**，改上游后重跑 `npm run build`（等价 `node layers/l3-suites/ppt/build/build-plugin.mjs`）。
能力清单与扩展方式见仓库 `docs/ARCHITECTURE.md` / `docs/EXTENDING.md`。

配套包：

- `@capyclaw/ppt-editor`：实时编辑器静态资产（可选成员；不装即 headless）；
- `capyclaw-ppt-skill-*`：2 个单 skill 包（工具手册 / 方案架构），每个独立版本、独立评测；
- `@capyclaw/ppt-suite`：组合入口，普通用户只装它。

## 契约（2.2）

- `ppt_capabilities` 返回 `contractVersion`、`packageVersion`、`toolCount`、
  工具清单（name/kind/since/capability）、`features`、`capabilities`（id/title/tags/tools）、
  `editorUrl`（headless 时为空）与 `editorAvailable`。
- `contract/ppt-contract.json` 是构建时快照；工具/能力清单由
  `src/mcp/tools/capabilities/*` 经 registry 派生，`src/mcp/contract.mjs` 只保留版本与报告格式。
- 工具名/参数/返回结构发生不兼容变化 → contract major +1；2 个 skill 包的 major 必须同步。
- `capyclaw-ppt-skill-*` 不 import 本包代码，只通过 `ppt_capabilities` 检查兼容性。

## 运行时接口

- `GET /healthz`：版本、contract、端口、deck 页数、编辑器是否安装/连接、seq/state、uptime。
- `GET /metrics`：Prometheus 文本指标（up/uptime/slides/seq/editor_connected/memory）。
- `GET /ui`：页面级命令队列（present/select/exit-present）。
- `GET /task/status`、`/task/checkpoints`、`POST /task/checkpoint`：任务进度与命名 checkpoint。
- MCP 调用会先按 `inputSchema` 校验参数；非法参数返回 `isError`，不再进实现。
- 编辑器顶栏：状态点、临时提示、本地快捷指令、导出 PPTX / 保存 JSON / 放映。
- 服务只绑定 `127.0.0.1`，并带 `nosniff` / `no-referrer` / `no-store` 响应头。

## 桌面窗口（基础设施能力）

编辑器页开在 DSH 界面的**主区舞台**里。窗口/舞台机制由 `@capyclaw/portal-hud` 提供——
自动摆窗的内容闸、链接拦截、几何与层序、会话副窗协调那整套的**唯一真源是它的 README**
（仓库 `layers/l4-shell/capyclaw-portal-hud/README.md`），本包不重复维护一份规格。这里只记
与 PPT 直接相关的两件事：

- **编辑地址**：装了编辑器包时是 `/capyclaw/ppt/`（同源相对路径）。当前会话有 deck
  （`has_deck`）时，舞台自动把它摆成铺满主区的窗、会话钉成副窗；没 deck 就露宿主背景板。
  也可以点聊天里的工作台/产物链接开进来（portal-hud 的通用链接拦截，按路径形状认）。
  headless 形态没有编辑器地址，直接在会话里用工具。
- **活动台账**：工作台就绪后由**内核适配器**（经 `os.workbench` 端口）记入，业务 `setup`
  不调 `recordActivity`；落盘 `$DSH_HOME/portal-ledger.json`（跨进程共享）。它**只记账、不开窗**；portal-hud 读这份
  台账补工作台标题/最近使用时间（纯装饰），成员资格仍由「当前注册 + 探活」决定，不由台账定。
  记账失败静默，不影响服务 / MCP / 编辑器。

## 持久化与恢复

- embedded 形态的家目录是 `~/.dsh/workbenches/ppt-workbench/`（可用 `hostDir` 覆写）；
  standalone 开发形态默认 `~/.dsh-ppt-bridge/`（可用 `PPT_BRIDGE_HOME` 覆写）。
- `deck.json`：deck 权威状态，原子落盘。**每个会话一份、一个会话一个目录**，
  形态与 DSH 自己的会话目录（`~/.dsh/sessions/<workspace>/<会话id>/`）一一对应：
  落在 `<sessionsHome>/<会话id>/deck.json`，`sessionsHome` = `PPT_SESSIONS_HOME` →
  有 workspace 后端时 `$DSH_HOME/ppt-sessions` → 否则 `<hostDir>/sessions`
  （DSH 里 `hostDir` 默认 `~/.dsh-ppt-bridge`）。
  请求经 `/capyclaw/ppt/s/<会话id>/…` 进来时选该会话那份；没有会话身份的请求（MCP 工具）
  落到编辑器页最近一次 `POST …/activate` 上报的那个会话。旧数据会在第一次打开时搬进新目录
  （上一版的 `<会话id>/state.json` → 更早的 work 键 `sessions/<会话id>/state.json` → 拆库前的
  全局 `state.json`，只给第一个会话，写 `<sessionsHome>/.seeded` 标记）。
- `journal.jsonl`：每次 push/applied/checkpoint 的追加日志，2MB 自动轮转（每个会话目录一份）。
- `manuscript.json`：稿件原文 + 媒体元数据，**每个会话一份**，跟着 `deck.json` 落在同一目录。
  它曾经是一个全局文件（`<hostDir>/manuscript.json`），导致新会话读到别的会话的稿子、
  `ppt_outline` 报 drift 之后整篇写进自己的 deck；现在缺文件就是「这个会话还没稿子」，
  旧全局稿子只交给和 deck 一起接手它的那个会话。
- `checkpoints/`：`ppt_task checkpoint` 保存的 deck 快照（每个会话目录一份）。
- `media/`：图片字节仓，按 sha256 内容寻址，**全局一份**（同一张图不重复存，也不含会话信息）。
- 启动时若 `seq > applied_seq`，自动重放未完成批次。

## 承载与地址

- **生产（embedded）**：插件在 dsh 宿主进程里，编辑器地址
  `/capyclaw/ppt/`（同源相对路径），桥在同一前缀下
  （`/capyclaw/ppt/api/desktop/works/ppt-bridge`），工具由内核适配器注册进宿主（工具名 `ppt_*`）。
  **没有端口可选、没有 relay 子进程**；dsh 重启即用新代码。
- 想换前缀/目录：在 profile patch 里覆写 `ppt-workbench` 行的
  `config: { mountPath, hostDir }`（`mountPath` 缺省 `/capyclaw/ppt`，`hostDir` 缺省
  `~/.dsh/workbenches/ppt-workbench`）。
- 想按 profile 选择能力：加 `config: { capabilities: ['text', 'image', ...] }`；
  `dependsOn` 会自动带上依赖能力，缺省为全部 24 个。
- **仅开发**的独立端口形态：`server/relay.mjs`（`--port` 缺省 0 = 由 OS 分配），
  自扫描/复用/`bridge.json` 发现逻辑都还在，但宿主不会走这条路。

## 也可脱离 dsh 独立运行（调试/演示）

```bash
node server/relay.mjs [--port <端口>]   # 桥 + 编辑器 + /mcp 一并拉起（仅开发；缺省让 OS 分配）
```

## 已知约束

- embedded 形态下工具是宿主原生工具（`ppt_*`）；只有 standalone 调试形态才有
  独立 MCP 端点，地址是启动日志里打印的那一行（**端口不写死**，每次可能不同）。
- `ppt_image` 的聊天附件按 `$DSH_HOME/attachments/v1/objects` 解析；跨机器
  贴图请重新粘贴。
- 默认走内置 clean 简洁版式，不依赖外部样式；更换新版 PPTist 后重跑
  `build-plugin.mjs` 即可。

## 许可

AGPL-3.0-or-later。编辑器运行时基于 [PPTist](https://github.com/pipipi-pikachu/PPTist)
（AGPL-3.0），详见 `THIRD_PARTY_NOTICES.md`。
