
### 构建库(layers/ · registry 外单独发布)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/document-workbench`](https://www.npmjs.com/package/@capyclaw/document-workbench) | 0.2.9 | 通用文档工作台框架：版本化文档会话、命令注册、桥路由、浏览器编辑器客户端与截图协 |
| [`@capyclaw/host-shell`](https://www.npmjs.com/package/@capyclaw/host-shell) | 0.1.8 | DSH 宿主壳标准件：零登录 auth-proxy、安全启动 start-saf |
| [`@capyclaw/plugin-kit`](https://www.npmjs.com/package/@capyclaw/plugin-kit) | 0.2.15 | DSH 插件基础设施标准件：HTTP/MCP、单实例锁、参数校验、技能 prov |
| [`@capyclaw/portal`](https://www.npmjs.com/package/@capyclaw/portal) | 0.1.17 | DSH 基础设施标准件：服务就绪后把它的页面弹成置顶小窗（Edge/Chromi |
| [`@capyclaw/suite-kit`](https://www.npmjs.com/package/@capyclaw/suite-kit) | 0.2.14 | DSH suite/domain 标准件（双重身份：构建期库 + 运行时库，暂不 |

### 基建插件(layers/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/asset-service`](https://www.npmjs.com/package/@capyclaw/asset-service) | 0.1.11 | DSH 公共资产插件：sha256 对象仓库、/assets 路由、base64 |
| [`@capyclaw/browser-skill-api`](https://www.npmjs.com/package/@capyclaw/browser-skill-api) | 0.2.10 | Browser skill：browser_* 工具契约、ref 快照语义、登录 |
| [`@capyclaw/browser-skill-browser`](https://www.npmjs.com/package/@capyclaw/browser-skill-browser) | 0.2.10 | Browser skill：浏览器操控总入口：按意图路由到实操、API 手册技能 |
| [`@capyclaw/browser-skill-ops`](https://www.npmjs.com/package/@capyclaw/browser-skill-ops) | 0.2.10 | Browser skill：快照→ref→动作→验证的互联网任务工作流 |
| [`@capyclaw/browser-suite`](https://www.npmjs.com/package/@capyclaw/browser-suite) | 0.2.51 | 浏览器操控宿主内嵌工作台（挂在 dsh 的 /capyclaw/browser， |
| [`@capyclaw/browser-workbench`](https://www.npmjs.com/package/@capyclaw/browser-workbench) | 0.1.28 | 浏览器操控工作台运行时：18 个 browser_* MCP 工具（导航/快照/ |
| [`@capyclaw/canvas-skill-api`](https://www.npmjs.com/package/@capyclaw/canvas-skill-api) | 0.3.9 | Canvas skill：canvas_* 工具契约、参数、命令白名单、撤销与页 |
| [`@capyclaw/canvas-skill-authoring`](https://www.npmjs.com/package/@capyclaw/canvas-skill-authoring) | 0.3.9 | Canvas skill：结构设计 → 块级写作 → 一次成稿 → 精修 |
| [`@capyclaw/canvas-skill-canvas`](https://www.npmjs.com/package/@capyclaw/canvas-skill-canvas) | 0.3.9 | Canvas skill：Canvas 总入口：按意图路由到成稿、执行、API  |
| [`@capyclaw/canvas-skill-editing`](https://www.npmjs.com/package/@capyclaw/canvas-skill-editing) | 0.3.9 | Canvas skill：指哪打哪的修改执行器：每步落盘、不审美、不审计、不回头 |
| [`@capyclaw/canvas-suite`](https://www.npmjs.com/package/@capyclaw/canvas-suite) | 0.3.54 | Canvas 宿主内嵌工作台（编辑器挂 dsh 的 /capyclaw/canv |
| [`@capyclaw/canvas-workbench`](https://www.npmjs.com/package/@capyclaw/canvas-workbench) | 0.2.30 | Canvas 文档工作台运行时：22 个 canvas_* MCP 工具（块级写 |
| [`@capyclaw/caption-map`](https://www.npmjs.com/package/@capyclaw/caption-map) | 0.4.9 | 区域映射 + 侧栏宽度固定：把侧栏底部入口行与面板列表映射到标题栏（Window |
| [`@capyclaw/capyclaw-file-center`](https://www.npmjs.com/package/@capyclaw/capyclaw-file-center) | 0.1.1 | CapyClaw 文件中心：唯一真源的共享文件目录（内容寻址字节 + 具名条目索 |
| [`@capyclaw/capyclaw-suite`](https://www.npmjs.com/package/@capyclaw/capyclaw-suite) | 0.1.8 | CapyClaw 顶栏会话标签宿主套件：tab-store 唯一真源 + 只读投 |
| [`@capyclaw/capyclaw-workbench`](https://www.npmjs.com/package/@capyclaw/capyclaw-workbench) | 0.1.11 | CapyClaw 顶栏会话标签宿主（标准接口版）：tab-store 唯一真源  |
| [`@capyclaw/chat-slot`](https://www.npmjs.com/package/@capyclaw/chat-slot) | 0.1.0 | 聊天窗停靠：把会话面板（标题 + 页签 + 正文 + 输入框）整块投影到侧栏列的 |
| [`@capyclaw/delegation-channel`](https://www.npmjs.com/package/@capyclaw/delegation-channel) | 0.1.2 | Subagent delegation channel for capyclaw |
| [`@capyclaw/editor-host`](https://www.npmjs.com/package/@capyclaw/editor-host) | 0.1.12 | DSH 公共编辑器宿主插件：静态托管、租约仲裁、心跳与连接状态，向插件提供 ct |
| [`@capyclaw/foundation`](https://www.npmjs.com/package/@capyclaw/foundation) | 0.1.29 | dsh 插件基石层：接口 ABI、插件加载器与内核服务 ctx.os |
| [`@capyclaw/framework`](https://www.npmjs.com/package/@capyclaw/framework) | 0.1.0 | CapyClaw 环境框架：一个包提供全部非 app 环境（基建服务 + 桌面外 |
| [`@capyclaw/gateway`](https://www.npmjs.com/package/@capyclaw/gateway) | 0.1.8 | 统一入口网关：把本会话产出的静态产物与工作台，挂到 DSH 自带 Web 服务的 |
| [`@capyclaw/mail-suite`](https://www.npmjs.com/package/@capyclaw/mail-suite) | 0.1.1 | 邮件工作台套件：workbench（本机 Himalaya 引擎 + 三栏页面  |
| [`@capyclaw/plugin-drop`](https://www.npmjs.com/package/@capyclaw/plugin-drop) | 0.1.8 | 把插件压缩包拖到插件页直接安装：自动解包、校验 package.json 与补丁 |
| [`@capyclaw/portal-hud`](https://www.npmjs.com/package/@capyclaw/portal-hud) | 0.5.0 | DSH 主区舞台（浏览器半）：把工作台 / 会话产物铺满主区那扇窗，会话跟着钉成 |
| [`@capyclaw/portal-hud-host`](https://www.npmjs.com/package/@capyclaw/portal-hud-host) | 0.5.0 | 主区舞台的宿主半：登记表/台账读取、GET /__portal_hud__/st |
| [`@capyclaw/ppt-editor`](https://www.npmjs.com/package/@capyclaw/ppt-editor) | 1.1.6 | PPT 工作台浏览器界面：PPTist 运行时资产 + 编辑器客户端（可选安装 |
| [`@capyclaw/ppt-skill-api`](https://www.npmjs.com/package/@capyclaw/ppt-skill-api) | 2.3.10 | PPT skill：PPTist 工具契约、稿件语法、容量、检查审计口径、错误处 |
| [`@capyclaw/ppt-skill-proposal`](https://www.npmjs.com/package/@capyclaw/ppt-skill-proposal) | 2.4.6 | PPT skill：叙事（SCQA/金字塔/一页一观点）+ 设计基线（单一强调色 |
| [`@capyclaw/ppt-suite`](https://www.npmjs.com/package/@capyclaw/ppt-suite) | 2.5.82 | PPT 工作台套件：workbench + 2 个独立 skill 包 + 文档 |
| [`@capyclaw/ppt-workbench`](https://www.npmjs.com/package/@capyclaw/ppt-workbench) | 2.5.82 | PPT 工作台运行时（headless 可用）：32 个 ppt_* MCP 工 |
| [`@capyclaw/rsp-suite`](https://www.npmjs.com/package/@capyclaw/rsp-suite) | 0.1.8 | RSP/1 远程屏幕控制端套件：workbench（画面只读 + 操控只写，rs |
| [`@capyclaw/service-broker`](https://www.npmjs.com/package/@capyclaw/service-broker) | 0.2.32 | DSH 服务中间件（唯一进程内插件）：按清单/结构化命令把各服务作为独立进程拉起 |
| [`@capyclaw/service-host`](https://www.npmjs.com/package/@capyclaw/service-host) | 0.1.14 | DSH 公共服务宿主插件：统一 HTTP 路由、健康检查、指标、单实例锁、端口复 |
| [`@capyclaw/session-keeper`](https://www.npmjs.com/package/@capyclaw/session-keeper) | 0.8.1 | Read-only tab projection + session keep- |
| [`@capyclaw/session-tabs`](https://www.npmjs.com/package/@capyclaw/session-tabs) | 0.10.1 | Thin browser-style session tab bar mount |
| [`@capyclaw/skin-clean`](https://www.npmjs.com/package/@capyclaw/skin-clean) | 0.2.7 | CapyClaw 品牌皮肤：侧边栏与欢迎页使用水豚 logo，侧边栏字标 Cap |
| [`@capyclaw/tool-host`](https://www.npmjs.com/package/@capyclaw/tool-host) | 0.3.8 | DSH 公共工具面插件：能力 DSL、工具注册表、参数校验、契约报告、MCP 协 |
| [`@capyclaw/wall-suite`](https://www.npmjs.com/package/@capyclaw/wall-suite) | 0.1.6 | 主区空态选择器（挂在 dsh 的 /capyclaw/wall，路由与端口由基建 |
| [`@capyclaw/wall-workbench`](https://www.npmjs.com/package/@capyclaw/wall-workbench) | 0.1.7 | 展示墙工作台运行时：主区空态选择器（列出已注册工作台类型，点选显式认领会话模式） |
| [`@capyclaw/window-kit`](https://www.npmjs.com/package/@capyclaw/window-kit) | 0.1.6 | 窗口几何与 dsh DOM 探针的唯一底座：fitRect 夹算式、frameL |
| [`capyclaw`](https://www.npmjs.com/package/capyclaw) | 0.15.0 | Portable DSH environment setup and profi |

### 工具链(tooling/tools/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/plugin-generator`](https://www.npmjs.com/package/@capyclaw/plugin-generator) | 1.0.1 | DSH 插件脚手架生成器：快速创建符合规范的插件骨架 |
| [`@capyclaw/plugin-validator`](https://www.npmjs.com/package/@capyclaw/plugin-validator) | 1.0.1 | DSH 插件强制验证工具：检查目录结构、依赖规范、代码质量 |
