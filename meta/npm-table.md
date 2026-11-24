
### 构建库(C/packages/ · registry 外单独发布)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/document-workbench`](https://www.npmjs.com/package/@capyclaw/document-workbench) | 0.2.3 | 通用文档工作台框架：版本化文档会话、命令注册、桥路由、浏览器编辑器客户端与截图协 |
| [`@capyclaw/host-shell`](https://www.npmjs.com/package/@capyclaw/host-shell) | 0.1.3 | DSH 宿主壳标准件：零登录 auth-proxy、安全启动 start-saf |
| [`@capyclaw/plugin-kit`](https://www.npmjs.com/package/@capyclaw/plugin-kit) | 0.2.7 | DSH 插件基础设施标准件：HTTP/MCP、单实例锁、参数校验、技能 prov |
| [`@capyclaw/portal`](https://www.npmjs.com/package/@capyclaw/portal) | 0.1.12 | DSH 基础设施标准件：服务就绪后把它的页面弹成置顶小窗（Edge/Chromi |
| [`@capyclaw/skills-service`](https://www.npmjs.com/package/@capyclaw/skills-service) | 0.2.2 | 可选 standalone 技能 HTTP 聚合服务：按套件清单 provide |
| [`@capyclaw/suite-kit`](https://www.npmjs.com/package/@capyclaw/suite-kit) | 0.2.0 | DSH suite/domain 标准件（双重身份：构建期库 + 运行时库，暂不 |

### 基建插件(C/packages/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/asset-service`](https://www.npmjs.com/package/@capyclaw/asset-service) | 0.1.5 | DSH 公共资产插件：sha256 对象仓库、/assets 路由、base64 |
| [`@capyclaw/editor-host`](https://www.npmjs.com/package/@capyclaw/editor-host) | 0.1.6 | DSH 公共编辑器宿主插件：静态托管、租约仲裁、心跳与连接状态，向插件提供 ct |
| [`@capyclaw/foundation`](https://www.npmjs.com/package/@capyclaw/foundation) | 0.1.10 | dsh 插件基石层：接口 ABI、插件加载器与内核服务 ctx.os |
| [`@capyclaw/gateway`](https://www.npmjs.com/package/@capyclaw/gateway) | 0.1.1 | 统一入口网关：把本会话产出的静态产物与工作台，挂到 DSH 自带 Web 服务的 |
| [`@capyclaw/service-broker`](https://www.npmjs.com/package/@capyclaw/service-broker) | 0.2.26 | DSH 服务中间件（唯一进程内插件）：按清单/结构化命令把各服务作为独立进程拉起 |
| [`@capyclaw/service-host`](https://www.npmjs.com/package/@capyclaw/service-host) | 0.1.6 | DSH 公共服务宿主插件：统一 HTTP 路由、健康检查、指标、单实例锁、端口复 |
| [`@capyclaw/tool-host`](https://www.npmjs.com/package/@capyclaw/tool-host) | 0.3.1 | DSH 公共工具面插件：能力 DSL、工具注册表、参数校验、契约报告、MCP 协 |
| [`@capyclaw/window-kit`](https://www.npmjs.com/package/@capyclaw/window-kit) | 0.1.0 | 窗口几何与 dsh DOM 探针的唯一底座：fitRect 夹算式、frameL |
| [`@capyclaw/work-store`](https://www.npmjs.com/package/@capyclaw/work-store) | 0.3.1 | DSH 通用作品持久化底座：SQLite(node:sqlite) 作品目录 + |

### 工具链(C/tools/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/plugin-generator`](https://www.npmjs.com/package/@capyclaw/plugin-generator) | 1.0.1 | DSH 插件脚手架生成器：快速创建符合规范的插件骨架 |
| [`@capyclaw/plugin-validator`](https://www.npmjs.com/package/@capyclaw/plugin-validator) | 1.0.1 | DSH 插件强制验证工具：检查目录结构、依赖规范、代码质量 |

### 官方插件(B/official/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/caption-map`](https://www.npmjs.com/package/@capyclaw/caption-map) | 0.3.1 | 区域映射 + 侧栏宽度固定 + 聊天窗停靠：把侧栏底部入口行与面板列表映射到 W |
| [`@capyclaw/caption-map-macos`](https://www.npmjs.com/package/@capyclaw/caption-map-macos) | 0.1.3 | macOS 版区域映射 + 侧栏宽度锁定（可选） + 聊天窗停靠：把侧栏底部入口 |
| [`@capyclaw/capyclaw`](https://www.npmjs.com/package/@capyclaw/capyclaw) | 0.2.0 | Portable DSH environment setup and profi |
| [`@capyclaw/chat-dock`](https://www.npmjs.com/package/@capyclaw/chat-dock) | 0.2.1 | 会话副窗：把 dsh 自己的会话面板钉成输入框正上方那扇停泊窗 |
| [`@capyclaw/ddr0-account`](https://www.npmjs.com/package/@capyclaw/ddr0-account) | 0.1.2 | 把「账号与余额」接到 ddr0.com：用 ddr0 账号登录，显示 point |
| [`@capyclaw/ddr0-client`](https://www.npmjs.com/package/@capyclaw/ddr0-client) | 1.0.5 | ddr0.com 客户端 - 在 DSH 中直接登录和浏览 ddr0 内容 by |
| [`@capyclaw/launch-engine`](https://www.npmjs.com/package/@capyclaw/launch-engine) | 0.1.3 | 按需激活引擎（组合根）：按 capability 注册表把「要求」解析成有序激活 |
| [`@capyclaw/launchpad`](https://www.npmjs.com/package/@capyclaw/launchpad) | 1.1.4 | 启动清单管理器 / 启动器：DSL 描述启动模式，管理界面点击启动、编辑、校验， |
| [`@capyclaw/llm-tempkey`](https://www.npmjs.com/package/@capyclaw/llm-tempkey) | 1.0.5 | DDH 千帆临时 Key 分发客户端：校验主站登录态 → 签发临时 LLM Ke |
| [`@capyclaw/my-works`](https://www.npmjs.com/package/@capyclaw/my-works) | 0.1.2 | 我的作品：DSH 侧边栏里的作品库 |
| [`@capyclaw/offline-ddr0`](https://www.npmjs.com/package/@capyclaw/offline-ddr0) | 1.9.0 | 真离线版 ddr0 + 作品/会话统一持久化地基：接口快照与作品代码打包在插件内 |
| [`@capyclaw/plugin-drop`](https://www.npmjs.com/package/@capyclaw/plugin-drop) | 0.1.2 | 把插件压缩包拖到插件页直接安装：自动解包、校验 package.json 与补丁 |
| [`@capyclaw/plugin-sync`](https://www.npmjs.com/package/@capyclaw/plugin-sync) | 0.1.3 | 把运行中的 dsh 插件集合与外部清单对齐：报告差异、按清单启用/停用 bund |
| [`@capyclaw/port-sidebar`](https://www.npmjs.com/package/@capyclaw/port-sidebar) | 1.0.6 | 在 DSH 右侧边栏稳定展示一个本机端口页面：每个会话的侧边栏都确保存在指向该端 |
| [`@capyclaw/portal-hud`](https://www.npmjs.com/package/@capyclaw/portal-hud) | 0.4.1 | DSH 主区舞台：把工作台 / 会话产物铺满主区那扇窗，会话跟着钉成副窗（副窗那 |
| [`@capyclaw/publisher`](https://www.npmjs.com/package/@capyclaw/publisher) | 0.1.5 | npm 发布器：插件页里把打包好的插件包拖进来就能发布或更新到 npm，发布后可 |
| [`@capyclaw/scrapling`](https://www.npmjs.com/package/@capyclaw/scrapling) | 1.1.7 | Scrapling 网页抓取集成：HTTP 抓取 + 纯 Node CSS 选择 |
| [`@capyclaw/session-keeper`](https://www.npmjs.com/package/@capyclaw/session-keeper) | 0.6.0 | Session keep-alive, heartbeat and tab-ad |
| [`@capyclaw/session-tabs`](https://www.npmjs.com/package/@capyclaw/session-tabs) | 0.9.0 | Thin browser-style session tab bar mount |
| [`@capyclaw/skin-aurora`](https://www.npmjs.com/package/@capyclaw/skin-aurora) | 0.1.3 | 极光皮肤：给 DSH Web 界面换上深空青紫极光配色与半透明星云底色，可在设置 |
| [`@capyclaw/skin-clean`](https://www.npmjs.com/package/@capyclaw/skin-clean) | 0.2.1 | CapyClaw 品牌皮肤：侧边栏与欢迎页使用水豚 logo，侧边栏字标 Cap |
| [`@capyclaw/windows-control`](https://www.npmjs.com/package/@capyclaw/windows-control) | 0.1.2 | Windows 桌面控制：托管 windows-mcp（UIA 树 / 截图 / |

### PPT 桥(A/projects/ppt/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/ppt-editor`](https://www.npmjs.com/package/@capyclaw/ppt-editor) | 1.1.0 | PPT 工作台浏览器界面：PPTist 运行时资产 + 编辑器客户端（可选安装 |
| [`@capyclaw/ppt-skill-api`](https://www.npmjs.com/package/@capyclaw/ppt-skill-api) | 2.3.4 | PPT skill：PPTist 工具契约、稿件语法、容量、检查审计口径、错误处 |
| [`@capyclaw/ppt-skill-proposal`](https://www.npmjs.com/package/@capyclaw/ppt-skill-proposal) | 2.4.0 | PPT skill：叙事（SCQA/金字塔/一页一观点）+ 设计基线（单一强调色 |
| [`@capyclaw/ppt-suite`](https://www.npmjs.com/package/@capyclaw/ppt-suite) | 2.5.70 | PPT 工作台套件：workbench + 2 个独立 skill 包 + 文档 |
| [`@capyclaw/ppt-workbench`](https://www.npmjs.com/package/@capyclaw/ppt-workbench) | 2.5.70 | PPT 工作台运行时（headless 可用）：32 个 ppt_* MCP 工 |

### Canvas 桥(A/projects/canvas/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/canvas-skill-api`](https://www.npmjs.com/package/@capyclaw/canvas-skill-api) | 0.3.3 | Canvas skill：canvas_* 工具契约、参数、命令白名单、撤销与页 |
| [`@capyclaw/canvas-skill-authoring`](https://www.npmjs.com/package/@capyclaw/canvas-skill-authoring) | 0.3.3 | Canvas skill：结构设计 → 块级写作 → 一次成稿 → 精修 |
| [`@capyclaw/canvas-skill-canvas`](https://www.npmjs.com/package/@capyclaw/canvas-skill-canvas) | 0.3.3 | Canvas skill：Canvas 总入口：按意图路由到成稿、执行、API  |
| [`@capyclaw/canvas-skill-editing`](https://www.npmjs.com/package/@capyclaw/canvas-skill-editing) | 0.3.3 | Canvas skill：指哪打哪的修改执行器：每步落盘、不审美、不审计、不回头 |
| [`@capyclaw/canvas-suite`](https://www.npmjs.com/package/@capyclaw/canvas-suite) | 0.3.42 | Canvas 宿主内嵌工作台（编辑器挂 dsh 的 /capyclaw/canv |
| [`@capyclaw/canvas-workbench`](https://www.npmjs.com/package/@capyclaw/canvas-workbench) | 0.2.22 | Canvas 文档工作台运行时：22 个 canvas_* MCP 工具（块级写 |

### Browser 桥(A/projects/browser/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/browser-skill-api`](https://www.npmjs.com/package/@capyclaw/browser-skill-api) | 0.2.4 | Browser skill：browser_* 工具契约、ref 快照语义、登录 |
| [`@capyclaw/browser-skill-browser`](https://www.npmjs.com/package/@capyclaw/browser-skill-browser) | 0.2.4 | Browser skill：浏览器操控总入口：按意图路由到实操、API 手册技能 |
| [`@capyclaw/browser-skill-ops`](https://www.npmjs.com/package/@capyclaw/browser-skill-ops) | 0.2.4 | Browser skill：快照→ref→动作→验证的互联网任务工作流 |
| [`@capyclaw/browser-suite`](https://www.npmjs.com/package/@capyclaw/browser-suite) | 0.2.38 | 浏览器操控宿主内嵌工作台（挂在 dsh 的 /capyclaw/browser， |
| [`@capyclaw/browser-workbench`](https://www.npmjs.com/package/@capyclaw/browser-workbench) | 0.1.20 | 浏览器操控工作台运行时：18 个 browser_* MCP 工具（导航/快照/ |

### Wall 桥(A/projects/wall/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/wall-suite`](https://www.npmjs.com/package/@capyclaw/wall-suite) | 0.1.0 | 主区空态选择器（挂在 dsh 的 /capyclaw/wall，路由与端口由基建 |
| [`@capyclaw/wall-workbench`](https://www.npmjs.com/package/@capyclaw/wall-workbench) | 0.1.0 | 展示墙工作台运行时：主区空态选择器（列出已注册工作台类型，点选显式认领会话模式） |

### CapyClaw 子会话工作台(A/projects/capyclaw/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/capyclaw-workbench`](https://www.npmjs.com/package/@capyclaw/capyclaw-workbench) | 0.1.0 | CapyClaw 子会话工作台运行时：7 个 capyclaw_* 工具（创建/ |
