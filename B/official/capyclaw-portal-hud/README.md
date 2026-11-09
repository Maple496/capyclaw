# @capyclaw/portal-hud —— 端口活动浮标 + 会话内窗口

DSH 界面里的两个东西，一个是**收件箱**，一个是**窗口管理器**：

- 基建每监听到一次端口活动（MCP 桥转发一次工具调用、service-broker 拉起一个服务），
  就在台账里给那个端口 **+1**；
- 右下角圆形浮标的徽标显示总次数，**99+ 封顶**；点开列出最近被操作过的端口、
  每个端口的次数、最后一次操作的时间；
- **点某个端口 → 在 dsh 界面里开一扇窗口**（`iframe`，里面就是那个端口的工作台）；
- 不再有「改一次内容就强弹一扇系统窗」的行为。

## 挂载：一个插槽 + 一个 portal

窗口方案照搬 `dsh-univer-office` 的浮窗（`lib/client.js:22788` 起的 `uvf_*`），
所以行为和它一致：窗口活在 dsh 页面里，**生命周期跟着 dsh 走**（dsh 最小化、
换标签、刷新都自然一起走），不占任务栏、不抢焦点。

| 位置 | 插槽 | 组件 id | 干什么 |
|---|---|---|---|
| 整帧浮层 | `shell.overlay` | `capyclaw-portal-hud` | 右下角浮标 + 端口活动面板（`order: 90`） |
| 整帧浮层 | `shell.overlay` | `capyclaw-portal-windows` | 窗口层（`order: 91`），再用 `createPortal` 送到 `document.body` |

**为什么窗口层要 portal 到 `document.body`**：窗口几何全按视口算（指针坐标、
`innerWidth/innerHeight`、顶栏 clearance），所以窗口层的 containing block 必须是视口。
插槽容器只要带 `transform` / `contain` / `will-change` / `filter`，`position: fixed` 的
containing block 就变成那一条容器——窗口会按「容器顶部 + y」画出来，而 y 又被夹在
`>= 12 + clearance`，于是**窗口永远贴在屏幕底部、往上拖也拖不动**（0.1.5 的真实 bug）。
`dsh-univer-office` 与 `dshmarket` 也都是 `createPortal` 到 `document.body`。
没有 `react-dom` 时退回原地渲染（至少窗口还在），`__internals.portalsToBody` 能看到当前走的是哪条路。


## 窗口行为（全部内建，业务侧不用声明）

| 行为 | 默认值 |
|---|---|
| 尺寸 | 560 × 420，最小 360 × 260（`W`，与 univer 一致） |
| 落位 | 右下角层叠，多开一扇错开 24px；`top` 让出 `--dsh-frame-top-clearance`（dsh 顶栏高度） |
| 拖动 | 整条标题栏（48px）拖动；交互期间盖一层透明遮罩，iframe 不抢指针 |
| 改尺寸 | 四边 + 四角共 8 个把手；最小 360 × 260，触底钉住对边 |
| 最大化 | `□` 或双击标题栏；`top = 12 + frameTopClearance`、左右下各留 12px，**永远让出 dsh 自己的标题条**；z 序 `1310+` |
| 折叠 | `—` 收成 48px 标题条并卸载 iframe（省内存），折叠态只留左右两个手柄 |
| 关闭 | `✕`；`Esc` 关掉最上面那扇 |
| 层次 | 点谁谁到最前（普通窗口 `1200+`，最大化 `1310+`） |
| 记忆 | 几何、折叠/最大化、面板开合都按端口记在 `localStorage`（`capyclaw.portalHud.v4`） |
| 视口变化 | 重新夹回视口，最大化态自动重铺 |
| 一个端口一扇 | 同一个 `id`（= 端口）只有一扇窗口 |

### 顶栏高度怎么算的（这就是「最大化盖住 dsh 关不掉」那个 bug 的修法）

`frameTopClearance()` 三级兜底：

1. CSS 变量 `--dsh-frame-top-clearance` → `--dsh-windows-titlebar-height` → `--dsh-frame-chrome-top`（取第一个 >0，上限 160）；
2. `html[data-windows-titlebar]` → 32px，`html[data-platform=darwin]` → 48px；
3. 启发式 `window.outerHeight - window.innerHeight`（0 < 差值 < 160 才用）。

所以宿主没发布变量、或者变量算成 0，最大化也不会盖住 dsh 的窗口按钮。

## 它和另外两个包的分工

| 位置 | 包 | 干什么 |
|---|---|---|
| 数据 | `@capyclaw/portal`（`lib/ledger.mjs`） | 端口活动台账：`$DSH_HOME/portal-ledger.json`，读/记/清 |
| 记账 | MCP 桥 / `@capyclaw/service-broker` | 每次调用/服务就绪 → `recordActivity()`，**不开窗** |
| 入口 | 本包 | 浮动图标 + 会话内窗口 + `/__portal_hud__/*` 路由 |

## HTTP 接口（宿主半）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/__portal_hud__/state` | `{ok,total,ports:[{id,title,url,port,count,lastAt}],updatedAt}` |
| POST | `/__portal_hud__/open` | `{id}` → `{ok,hwnd,reused,url}`；**显式**开系统窗口（CLI/脚本用，界面上没有入口） |
| POST | `/__portal_hud__/close` | `{id}` → 收起该系统窗口 |
| POST | `/__portal_hud__/clear` | 清空计数 |

`/state` 只 GET/HEAD；写接口只 POST。写请求带 `Origin` 时必须同源（`hudOrigin` 或
`127.0.0.1` / `localhost` / `[::1]`），没带 `Origin` 时必须 `content-type: application/json`
（跨站表单发不出来）。台账不存在时 `/state` 返回 **503 + error**，不伪装成空列表。

## 浏览器半的组件契约

- 两个注册项都带稳定 id（见上表），`data-capyclaw-portal-card="<端口 id>"` 标在窗口根节点；
- 窗口层只画在 `document.body` 下的 `[data-capyclaw-portal-host]` 里（portal），
  插槽里渲染出来是空的——这样坐标才按视口算，不会再被插槽容器拖到屏幕底部；
- 交互期间窗口根节点带 `data-interaction="move|resize"`，遮罩靠它生效；
- iframe 直接指向该端口的工作台首页，**不注入任何脚本**；
- `module.exports.__internals` 暴露 `W` / `STORE_KEY` / `badgeText` / `endpointLabel` /
  `stateView` / `viewport` / `fitRect` / `initialRect` / `moveRect` / `resizeRect` /
  `readStored` / `store` / `WindowsLayer` / `PortalLayer` / `portalsToBody`，
  便于单测而不必渲染整棵树（SSR 不执行 effect、也不支持 portal，所以测试渲染 `WindowsLayer`）。

## 安装

```bash
dsh plugin add /绝对路径/B/official/capyclaw-portal-hud
```

或在会话里用 `plugin_manager` 的 `install_bundle`（target = 包目录绝对路径）。
本机 profile 里它是 `link:` 到仓库目录，改完只需**刷新浏览器**（`Ctrl+Shift+R`）让
client bundle 重新拉取。

## 依赖

`@capyclaw/portal` 是纯库包（无 `dsh` 字段、不进 npm），被 vendor 在各套件与 core 的
`node_modules` 下。宿主半按「裸名 → `$DSH_HOME/profiles/*/node_modules/@capyclaw/{core,ppt-suite,canvas-suite,browser-suite}` →
`%LOCALAPPDATA%/dsh-drop-plugins/*`」的顺序找第一份能 `import` 的，因此装完任一含 portal 的套件即可用。

## 开关

- `DSH_PORTAL=0`：彻底禁用**系统窗口**（会话内窗口不受影响，只是显式 `/open` 会返回跳过原因）。
- `DSH_PORTAL_LEDGER`：覆盖台账文件路径（测试用）。
- 控制台里 `__DSH_PORTAL_HUD__` 可看到宿主半的状态（台账路径、候选路径、错误）。

## 测试

```bash
npm --prefix B/official/capyclaw-portal-hud test
```

- `test/routes.test.mjs`：宿主四条路由的方法守卫、同源、JSON 约束、404、卸载释放；
- `test/client.render.test.mjs`：最小宿主里装载客户端 bundle、两个插槽注册、服务端渲染出
  浮标 / 窗口 / iframe / 折叠形态，并直接验几何（层叠落位、越界夹取、八向缩放、
  **最大化只吃顶栏以下**）与「界面不再有系统窗口入口」（不需要起 dsh）。
