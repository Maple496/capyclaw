# 墨板取图 · @capyclaw/ink-capture

**一块笔迹画板；DSH 从自己的网页端口读它的画面（PNG），不修改它。**

墨板不单独占端口：页面上在 DSH 自带网页端口的 `/plugins/ink-capture-board/` 前缀下，
工具 `ink_screenshot` / `ink_transcribe` / `ink_status` 直接注册进 DSH 工具表。

```
墨板页面  ── 长轮询取图请求 ──►  DSH 网页端口 /plugins/ink-capture-board  ◄── 原生工具调用 ──  DSH
   │                                        │
   └──── PNG dataURL 回传 ──────────────────┘
                                            └── 落盘 shots/ink-*.png + 图片内容返回模型
```

和上一版「DSH 覆盖层画笔」的区别：

| 对比项 | 覆盖层画笔（旧） | 墨板取图（本插件） |
|---|---|---|
| 画在哪 | 注入 DSH 前端页面 | 挂在 DSH 端口上的独立页面 |
| 笔事件 | 要拦截、会和 DSH 抢手势 | 完全不碰 DSH，笔只画在墨板里 |
| DSH 的角色 | 修改页面内容 | **只读取画面**，没有任何写工具 |
| 端口 | —— | 不新增：宿主网页端口的一个前缀 |

## 运行

独立跑（不需要装进 DSH，调试用）：

```bash
node lib/server.mjs                 # 默认 http://127.0.0.1:39317/
node lib/server.mjs --port 39318    # 换端口
```

打开 <http://127.0.0.1:39317/>，用笔或鼠标直接写画。

装进 DSH 之后就没有这个端口了，页面地址是 `http://127.0.0.1:10170/plugins/ink-capture-board/`
（端口以 `dsh web` 实际打印的为准）。

## 安装进 DSH

推荐走 Web 界面：侧边栏「插件」→ 安装 → 填本目录绝对路径，装完**重启 DSH**。

也可以用本机 CLI（桌面版自带，不在 PATH 时用完整路径）：

```powershell
& (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd') `
  plugin --profile desktop add `
  (Resolve-Path ".\archive\official\capyclaw-ink-capture").Path
```

包里的 [`cordis.patch.yml`](./cordis.patch.yml) 只插入一行 `ink-capture`。**不再需要
`@deepseek-ai/dsh-mcp-client` 的 loopback row**：以前那个 row 要写死
`http://127.0.0.1:39317/mcp`，挂到宿主前缀之后这个地址就不成立了，所以工具改走原生工具面。

重启后，DSH 的工具表里会出现：

| 工具 | 返回 | 作用 |
|---|---|---|
| `ink_screenshot` | **图片 + 一行 PNG 路径** | 取画面并存盘；默认裁到笔迹范围、纯白底；`full=true` 取整页，`max` 限制长边 |
| `ink_transcribe` | **图片 + 一句转写提示** | 只用来读字：不返回路径、不落盘，结果里固定写「只转写画面中的文字」 |
| `ink_status` | 文本 JSON | 是否在线、尺寸、笔画数、最近截图 |

> 为什么默认只回图片和路径？因为工具结果里的尺寸、笔画数、“已保存到……”之类文字会把模型带进“核对文件/数笔画/解释链路”的任务模式；转写场景直接给图和固定提示，模型就会直接给文字。

> 想让它常驻右侧边栏，可以配合 `@capyclaw/port-sidebar`：设置
> `DSH_PORT_SIDEBAR_URL=http://127.0.0.1:10170/plugins/ink-capture-board/` 后重启 DSH
> （端口同样以 `dsh web` 打印的为准）。

## 使用

1. 浏览器打开 `http://127.0.0.1:10170/plugins/ink-capture-board/`；
2. 画；
3. 对 DSH 说「读一下墨板」或「看一下墨板」。

- 「读一下」走 `ink_transcribe`：只回裁剪后的白底图 + 转写提示，模型直接给文字；
- 「看一下」走 `ink_screenshot`：回图 + 落盘路径，适合留档/引用；
- 两个工具都不改画面。

## 导出约定（避免背景噪点）

- 页面上的**点阵只画在背景层**（CSS），画布本身透明；导出时只把透明画布合成到**纯白底**上，所以 PNG 里没有纸张色偏、也没有网格点。
- 默认按墨迹包围盒裁剪，四周留 24px 空白，长边最多 1280px；空白区域不再占满整张图。
- 需要整页时传 `ink_screenshot { full: true }`；需要更小图时传 `max`。

## 设计约定

- **只读**：没有任何写画面、清空、回放的 MCP 工具。笔迹只由人产生。
- **取图是请求式的**：工具调用时页面才合成 PNG，不做持续录屏；页面被关闭或整页休眠时，`ink_screenshot` 会给出明确的重试提示。
- **断线可见**：页面每 3s 心跳认领，并保持一条长轮询；后台标签页的定时器会被浏览器节流，但长轮询不会，所以「切到后台」仍可正常取图。真正关掉页面后，`ink_status` 会显示未连接。
- **并发串行**：同时发起的多次取图排队执行，不会互相覆盖请求。
- **两种形态复用同一份画板**：[`editor/board.js`](./editor/board.js) 检测到 `window.Work` 时走 `Work.register({ mount, destroy })`，可以直接作为 ddr0 的 view-decorator 作品；否则挂到 `#stage` 作为独立页面。页面里的 API 请求全用相对路径（`api/ink/...`），所以在根路径和前缀下都能用。

## 结构

```text
capyclaw-ink-capture/
├── plugin.mjs              # DSH 宿主半：own-server@1（HTTP 面）+ tool-provider@1（工具面）
├── cordis.patch.yml        # 只插入插件行：不需要 MCP 客户端 row
├── lib/
│   ├── server.mjs          # 页面、取图桥、PNG 落盘、工具实现（可独立起端口调试）
│   ├── mcp.mjs             # 最小 MCP Streamable HTTP 处理器（独立模式仍可用）
│   └── http.mjs            # JSON 收发 / body 上限 / 断连防护
├── editor/
│   ├── index.html          # 墨板界面（UI 不含在导出图里）
│   ├── board.js            # 笔迹画板（单文件，Work / 独立页面两用）
│   └── editor.js           # 认领 / 长轮询 / 合成回传
└── test/
    ├── board.test.mjs      # 画板状态机、dpr 变换、Work 注册
    ├── editor.test.mjs     # 页面取图闭环
    ├── bridge.test.mjs     # MCP + 端口 + 落盘 + 并发 + 复用
    ├── plugin.test.mjs     # ABI 形状 + 独立模式生命周期
    └── e2e.cjs             # 真实 Chromium 渲染与取图（可选）
```

## 验证

```bash
npm test        # node --test test/*.test.mjs

# 另开一个终端起服务，再跑真实浏览器检查
node lib/server.mjs --port 39317
node test/e2e.cjs http://127.0.0.1:39317
```

`e2e.cjs` 会画出两笔、调用 `ink_screenshot` 与 `ink_transcribe`，并输出
`test/.artifacts/ink-board-ui.png`（界面图）、`ink-capture-shot.png`（截图工具返回）
与 `ink-capture-transcribe.png`（转写工具返回）；同时断言导出是纯白底、已裁剪、长边 ≤1280。

![界面预览](./assets/preview.png)

![取到的画面](./assets/shot-example.png)

## 端口与配置

| 项 | 默认值 | 说明 |
|---|---|---|
| 端口（装进 DSH 后） | **没有** | HTTP 面是宿主网页端口上的 `/plugins/ink-capture-board` 前缀，不会撞端口 |
| 端口（独立调试） | `39317` | `node lib/server.mjs --port …`；`config.port` 只在宿主没有网页端口时兜底 |
| 截图目录 | `~/.dsh-ink-capture/shots/` | 每次 `ink_screenshot` 一个 PNG（`ink_transcribe` 不落盘） |
| 导出底色 | 纯白 `#ffffff` | 页面点阵只在背景层，不进入导出 |
| 导出裁剪 | 墨迹包围盒 + 24px 留白 | `full=true` 关闭裁剪 |
| 导出长边 | `1280` | 只缩小不放大；`max` 可覆盖（160–4096） |
| 绑定地址 | `127.0.0.1` | 仅本机 |

`plugin.mjs` 支持 `config.port` / `config.hostDir`：`port` 只在宿主没有 `os.web` 能力时才会用到；
`hostDir` 覆盖截图目录。独立运行用 `--port` / `--dir`。

## 常见问题

| 现象 | 处理 |
|---|---|
| DSH 工具表里没有 `ink_screenshot` | 确认已安装并**重启** DSH；`ink_status` 应能返回在线状态 |
| `ink_screenshot` 报「墨板页面还没有打开」 | 先在浏览器打开墨板页面，等右上角变成「等 DSH 取图」 |
| `ink_screenshot` 报超时 | 页面可能被关闭或整页休眠；刷新墨板页面再试 |
| 只想要文字、不想要路径 | 用 `ink_transcribe`；它只回裁剪图和「只转写」提示 |
| 想清空重画 | 页面右上角「清空」或 `Ctrl+Z` 撤销；这些操作不会暴露给 DSH |
| 旧版升级上来后 MCP row 报连不上 | 把 `cordis.patch.yml` 里 `mcp-ink` 那段删掉：工具现在走原生工具面，不再需要 loopback MCP 行 |
