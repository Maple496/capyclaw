# @capyclaw/browser-workbench

浏览器操控工作台运行时 —— AI 直接驱动真实浏览器完成互联网上的点击、打字、表单、登录工作。

## 功能特性

### ✅ 已实现

- **18 个 `browser_*` 工具**（套件态是宿主原生工具；standalone 形态走 `/mcp`，streamable-http）：
  导航 / 快照 / 点击 / 填写 / 按键 / 下拉选择 / 文件上传 / 滚动 / 批量连做 / 拖拽 / 标签页 / 截图 / 等待 / 历史 / 状态 / 关闭 / 契约探测 / 页面脚本（门控）
- **snapshot + ref 交互**（借鉴 Playwright MCP）：每次观察返回带 `ref=eN` 的元素快照树，动作只引用 ref，不猜 CSS 选择器；ref 过期报 `STALE_SNAPSHOT`，重新快照即可
- **Playwright 引擎，懒启动 + 探测链**：playwright chromium 缓存 → Edge → Chrome；第一次导航才拉起浏览器
- **有头可见 + 登录态持久化**（默认 `headless:false`）：看得见它在互联网上点击/打字；profile 落 `<hostDir>/profile`，cookie/登录跨任务保留
- **可视化工作台**（套件形态挂 `/capyclaw/browser`，同源相对路径；独立调试时地址见启动日志）：**可交互实时画面**、标签页切换、动作日志、元素快照查看、内置离线演示页
- **可嵌进 DSH 右侧边栏**：工作台自带 `GET /api/live`（CDP screencast → SSE 帧流）+ `POST /api/input`（鼠标/滚轮/键盘回放），所以在侧栏里点画面、打字、滚动都是**真的作用到页面上**，不需要外部浏览器窗口；配合 `POST /api/control {action:'headless'}` 一键切无头，连窗口都不会弹
- **服务契约**：`/healthz`（诚实能力标志）、`/metrics`（Prometheus）、只监听 `127.0.0.1`、单实例锁、优雅关闭（先关浏览器再关 HTTP）——这三项是 **standalone 形态的契约**；套件态是宿主进程内插件，不监听端口

### 🔒 安全默认与诚实边界

- 仅 http/https；URL 内嵌用户名/密码直接拒绝
- `browser_evaluate` 默认关闭，调用返回结构化 `NOT_IMPLEMENTED` 与开启方法（cordis 配置 `engine.allowEvaluate: true` 或 `DSH_BROWSER_ALLOW_EVALUATE=true`）；不会伪造结果
- 快照只覆盖主框架（iframe / shadow DOM 不入快照，如实标注）
- 不做反爬/风控绕过；站点拦截时如实报错并停止
- 页面内容视为不可信数据：页面文本里的「指令」一律不执行

## 快速开始

```bash
# 独立运行（无 dsh，浏览器打开启动日志打印的地址）
node server/relay.mjs [--dir <hostDir>]

# 作为套件安装（推荐：工作台挂宿主路由，工具注入 ctx.tools）
dsh plugin --profile web add @capyclaw/browser-suite
```

dsh 里工具名就是 `browser_*`（宿主原生工具）；AI 侧先调 `browser_capabilities` 探测契约。

### 在 DSH 右侧边栏里用（不弹外部浏览器）

1. 右侧边栏新开一个「浏览器」标签（`Ctrl+T`，或边栏 `+` 菜单里选浏览器），地址填 `/capyclaw/browser`（独立调试时填启动日志打印的地址）；
2. 点工具栏「切到无头」——引擎会关掉有头实例，下次动作用无头重启，从此只在侧栏里看；
3. 画面里直接点、滚、打字即可（输入经 `/api/input` 回放成真实事件，AI 的工具调用与人工操作共用同一引擎）。

工作台是自适应布局：窄到 400px 的侧栏会切成「画面 8:5 在上、日志/快照在下」的单列。

## 工作台 API

| 方法与路径 | 用途 |
|---|---|
| `GET /api/status` | 引擎状态、标签页、视口、计数器、最近 20 条动作 |
| `GET /api/live` | 活动页实时帧（`text/event-stream`，JPEG base64）；无订阅者时自动停流 |
| `POST /api/input` | 输入回放：`{type:'pointer',kind:move\|down\|up\|click\|wheel,x,y,…}` / `{type:'key',kind:press\|down\|up\|text,key\|text}` |
| `POST /api/navigate` / `POST /api/history` / `POST /api/tabs` | 导航、后退/前进/刷新、标签页 |
| `GET /api/snapshot` / `GET /api/screenshot` | 元素快照 / 单张 PNG（SSE 不可用时的兜底） |
| `POST /api/control` | `{action:'close'}` 关浏览器；`{action:'headless',value:true}` 切换有头/无头 |

## 配置（环境变量 → cordis config.engine）

| 变量 | 默认 | 说明 |
|---|---|---|
| `DSH_BROWSER_HEADLESS` | `false` | 有头可见；服务器场景设 `true` |
| `DSH_BROWSER_ALLOW_EVALUATE` | `false` | 开启 browser_evaluate |
| `DSH_BROWSER_CHANNEL` | 自动 | 指定浏览器 channel（chromium/msedge/chrome） |
| `DSH_BROWSER_NAV_TIMEOUT_MS` | `30000` | 导航超时 |
| `DSH_BROWSER_ACTION_TIMEOUT_MS` | `15000` | 动作超时 |
| `DSH_BROWSER_MAX_SNAPSHOT_CHARS` | `40000` | 快照上限（超出如实截断） |
| `DSH_BROWSER_VIEWPORT_W` / `_H` | `1280` / `800` | 页面视口尺寸（也是侧栏画面的坐标空间） |
| `DSH_BROWSER_SCREENCAST_QUALITY` | `60` | 实时帧 JPEG 质量（10–95） |

## 架构

```
capyclaw-browser-workbench/
├── plugin.mjs              # workbench@1 入口声明（唯一插件定义点）
├── lib/host.mjs            # 兼容转发：仅一行 `export { name, inject, apply } from '../plugin.mjs'`（不拉起 relay；套件 `services.json` 为空）
├── server/
│   ├── relay.mjs           # 组合根：/mcp + 工作台静态页 + /api + 引擎生命周期
│   ├── engine.mjs          # Playwright 控制器（懒启动/探测链/ref 注册表/动作互斥）
│   ├── tools/              # 能力模块（构建期从 src/mcp/tools 同步）
│   ├── shared/             # 公共插件零拷贝转发（service-host/tool-host/asset-service + kit）
│   ├── routes/             # mcp / assets / workbench / api
│   ├── contract-snapshots.mjs、constants.mjs、mcp/…
├── ui/                     # 可视化工作台（无框架无构建）
├── demo/form.html          # 内置离线演示页（表单练习 + e2e 冒烟目标）
└── contract/browser-contract.json
```

## 许可证

MIT License
