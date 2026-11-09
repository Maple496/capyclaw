# @capyclaw/portal-hud —— 端口活动浮标

DSH 界面右下角的一枚圆形浮动按钮。它是「端口/窗口」这套基础设施的**收件箱**：

- 基建每监听到一次端口活动（MCP 桥转发一次工具调用、service-broker 拉起一个服务），
  就在台账里给那个端口 **+1**；
- 徽标显示总次数，**99+ 封顶**；
- 点开按钮 → 列出最近被操作过的端口、每个端口的次数、最后一次操作的时间；
- **点某个端口** → 基建把那一扇窗开出来（同一个 URL 永远只有一扇，已在就复用）；
- 不再有任何「改一次内容就强弹一扇窗」的行为。

## 它和另外两个包的分工

| 位置 | 包 | 干什么 |
|---|---|---|
| 数据 | `@capyclaw/portal`（`lib/ledger.mjs`） | 端口活动台账：`$DSH_HOME/portal-ledger.json`，读/记/清 |
| 记账 | MCP 桥 / `@capyclaw/service-broker` | 每次调用/服务就绪 → `recordActivity()`，**不开窗** |
| 入口 | 本包 | 浮动图标 + `/__portal_hud__/*` 路由；点端口才 `openServiceWindow()` |

## HTTP 接口（宿主半）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/__portal_hud__/state` | `{ok,total,ports:[{id,title,url,port,count,lastAt}],updatedAt}` |
| POST | `/__portal_hud__/open` | `{id}` → `{ok,hwnd,reused,url}`；按 URL 去重 |
| POST | `/__portal_hud__/close` | `{id}` → 收起该端口的窗口 |
| POST | `/__portal_hud__/clear` | 清空计数 |

写接口只接受同源（`127.0.0.1` / `localhost`）请求。

## 安装

```bash
dsh plugin add /绝对路径/B/official/capyclaw-portal-hud
```

或在会话里用 `plugin_manager` 的 `install_bundle`（target = 包目录绝对路径）。

## 依赖

`@capyclaw/portal` 是纯库包（无 `dsh` 字段、不进 npm），被 vendor 在各套件与 core 的
`node_modules` 下。宿主半按「裸名 → `$DSH_HOME/profiles/*/node_modules/@capyclaw/{core,ppt-suite,canvas-suite,browser-suite}` →
`%LOCALAPPDATA%/dsh-drop-plugins/*`」的顺序找第一份能 `import` 的，因此装完任一含 portal 的套件即可用。

## 开关

- `DSH_PORTAL=0`：彻底禁用开窗（浮动图标仍在，点端口会显示跳过原因）。
- `DSH_PORTAL_LEDGER`：覆盖台账文件路径（测试用）。
- 控制台里 `__DSH_PORTAL_HUD__` 可看到宿主半的状态（台账路径、候选路径、错误）。
