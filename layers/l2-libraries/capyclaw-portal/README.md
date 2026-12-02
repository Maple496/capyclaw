# @capyclaw/portal

DSH 基础设施标准件：**服务就绪那一刻，把它的页面弹成一扇置顶小窗**。

业务插件不写窗口代码，只在 `services.json` 里声明就行；端口分配、进程拉起、健康检查仍然归
`@capyclaw/service-host`（端口）与 `@capyclaw/service-broker`（进程），这个包只管「窗口」。

## 用法

业务侧（`services.json`）：

```jsonc
{
  "id": "ppt-workbench",
  "cmd": "node ${PACKAGE_DIR}/node_modules/@capyclaw/ppt-workbench/server/relay.mjs --port ${PORT} --dir ${PACKAGE_DIR}/.host",
  "ports": { "main": "auto" },
  "url": "http://127.0.0.1:${PORT}",
  "healthPath": "/healthz",
  "window": { "title": "PPT 工作台", "width": 820, "height": 940, "anchor": "right" }
}
```

基建侧（broker / 桥在服务就绪后调用一次）：

```js
import { openServiceWindow, closeServiceWindow } from '@capyclaw/portal'

await openServiceWindow({
  id: spec.id,                     // 窗口身份，同一 id 复用同一扇窗
  url: `http://127.0.0.1:${port}`, // 服务首页
  window: spec.window,             // 上面的声明
})
```

## `window` 声明

| 字段 | 默认 | 说明 |
|---|---|---|
| `title` | `工作台` | 窗口标题（Chromium 会按页面 `<title>` 覆盖，这里会反复纠正） |
| `width` / `height` | `820` × `940`（DIP） | 窗口尺寸 |
| `anchor` | `right` | `right` / `left` / `center` |
| `margin` | `24` | 贴边留白（DIP） |
| `topmost` | `true` | 置顶 |
| `frameless` | `false` | 拆原生边框（实测会多出一条 Chromium 自绘标题栏，不建议） |

`window: false` 或省略 → 不弹窗，服务行为完全不变。

## 行为约定

- **只在服务就绪那一刻弹一次**：被最小化或关掉之后不会自己弹回来；窗口复用按 `id` 判定，
  端口变了（`ports.main: "auto"` 重启换端口）会关掉旧窗、开新窗，避免停在死端口。
- **不抢焦点**：开窗不调 `SetForegroundWindow`，用户正在聊天框打字时不会被打断。
- **失败不影响服务**：任何异常都只是返回值里的 `skipped` / 抛给调用方的日志，启动流程照走。
- 窗口 = Edge/Chrome 的 `--app` 窗口（无地址栏、无标签栏），顶部只有系统那一行标题栏 + `— □ ✕`。

## 开关

| 环境变量 | 作用 |
|---|---|
| `DSH_PORTAL=0` | 全局关闭弹窗 |
| `DSH_PORTAL_BROWSER` | 指定浏览器可执行文件（默认找 Edge，其次 Chrome） |
| `DSH_PORTAL_HOME` | 浏览器 profile 根目录（默认 `%LOCALAPPDATA%\capyclaw\portal`） |
| `DSH_PORTAL_DEBUG=1` | 打印行协议收发，排查「弹窗没出现」 |
| `DSH_PORTAL_POWERSHELL` | 指定 powershell.exe 路径 |

## 平台

- **Windows**：`lib/portal-agent.ps1`，常驻 PowerShell 子进程，JSON 行协议；支持置顶/几何校正。
- **macOS**：`lib/portal-darwin.mjs`，每扇窗一个独立的 Chromium `--app` 进程（detached，宿主退出不连带杀窗）。需要装 Chrome/Edge/Chromium/Brave 之一。**有意降级**：`topmost`/`frameless` 按普通 app 窗处理（macOS 无可靠对应），不跟踪最小化态，`focus` 走 System Events（需辅助功能权限，失败静默）。
- **其它平台**：`openServiceWindow` 返回 `{ skipped }`，调用方按「没有弹窗」处理。
