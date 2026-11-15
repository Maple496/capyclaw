# @capyclaw/windows-control

把 [Windows-MCP](https://github.com/CursorTouch/Windows-MCP) 的 21 个桌面工具接入 DSH：
UIA 树快照、截图、键鼠、应用启动、PowerShell、注册表、文件、剪贴板、进程、通知。

插件本身不做 Windows 自动化，只负责三件事：

1. 用 `uvx` 拉起并守护 `windows-mcp serve`（Python 3.14，Streamable HTTP）；
2. 对外提供固定端口的 `/mcp` 代理与 `/healthz`；
3. 注入本地工具 `windows_capabilities`，满足 suite 契约检查。

```
dsh ── runtime-driver ──> relay(node, :39660) ──proxy──> windows-mcp(python, 临时端口)
                                │
                                └─ /healthz  /metrics  /mcp
```

## 工具面

默认全量暴露 21 个上游工具（可用 `tools` / `excludeTools` 裁剪）：

| 类别 | 工具 |
|---|---|
| 观察 | `Snapshot` `Screenshot` `DisplayInventory` `ControlStatus` `Wait` `WaitFor` |
| 输入 | `Click` `Type` `Scroll` `Move` `Shortcut` `MultiSelect` `MultiEdit` |
| 应用 | `App` |
| 系统 | `PowerShell` `Process` `Registry` `FileSystem` `Clipboard` `Notification` `Scrape` |

另加 1 个本地工具：

- `windows_capabilities`：返回 `contractVersion`、上游版本/状态、工具清单与生效配置。

模型侧看到的名字是 `mcp__windows__<Tool>`，例如 `mcp__windows__Snapshot`。

## 运行前提

- **Windows 10 / 11**（上游要求；本插件 `dsh.platform = desktop`）
- **uv**（提供 `uvx`）。安装：`pip install uv` 或 `winget install astral-sh.uv`
- 首次运行需要网络：`uvx` 会下载 Python 3.14（约 30MB）和 86 个依赖包。
  国内网络建议配置镜像，否则会卡在 python-build-standalone 下载：

  ```yaml
  config:
    mirror: "https://registry.npmmirror.com/-/binary/python-build-standalone"
  ```

  也可以在启动 dsh 前设置 `UV_PYTHON_INSTALL_MIRROR`。

首次启动通常 1–2 分钟；之后 `uv` 缓存命中，冷启动约数秒。

## 启用

`cordis.patch.yml` 已包含完整 rows：

```yaml
- insert:
    - id: windows-control
      name: "@capyclaw/windows-control"
      config:
        package: "windows-mcp==0.8.8"
        python: "3.14"
        telemetry: false
    - id: mcp-windows
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: windows
        transport: streamable-http
        # 值形如 http://<relay 地址>/mcp；真实值以本包 cordis.patch.yml 为准
        url: "<relay 地址>/mcp"
        failOnStartupError: false
        toolCallTimeoutMs: 180000
```

端点固定（`dsh-mcp-client` 的 URL 在 profile 注入时已确定，不能用 `auto`）：具体值以本包
`cordis.patch.yml` 为准，改要两处一起改。

## 配置

| key | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| `package` | `DSH_WINDOWS_MCP_PACKAGE` | `windows-mcp==0.8.8` | 上游包与版本（升级只改这里） |
| `python` | `DSH_WINDOWS_MCP_PYTHON` | `3.14` | 上游要求的 Python 版本 |
| `uvxPath` | `DSH_WINDOWS_MCP_UVX` | `uvx` | PATH 里找不到时给绝对路径 |
| `tools` | `DSH_WINDOWS_MCP_TOOLS` | 空=全量 | 显式白名单，逗号分隔 |
| `excludeTools` | `DSH_WINDOWS_MCP_EXCLUDE_TOOLS` | 空 | 黑名单，逗号分隔（白名单优先） |
| `telemetry` | `DSH_WINDOWS_MCP_TELEMETRY` | `false` | 上游 posthog 匿名遥测，默认关闭 |
| `screenshotFlash` | `DSH_WINDOWS_MCP_FLASH` | `true` | 截图时画高亮边框 |
| `stateless` | `DSH_WINDOWS_MCP_STATELESS` | `true` | 上游无会话 HTTP，重启后客户端免重新握手 |
| `mirror` | `DSH_WINDOWS_MCP_MIRROR` | 空 | Python 下载镜像 |
| `startupTimeoutMs` | `DSH_WINDOWS_MCP_STARTUP_TIMEOUT_MS` | `180000` | 等上游就绪的上限 |
| `requestTimeoutMs` | `DSH_WINDOWS_MCP_REQUEST_TIMEOUT_MS` | `180000` | 单次代理请求超时 |
| `logDir` | `DSH_WINDOWS_MCP_LOG_DIR` | `~/.dsh-windows-control` | relay 日志目录（2MB 轮转） |

示例：只暴露观察类工具

```yaml
config:
  tools: ["Snapshot", "Screenshot", "DisplayInventory", "ControlStatus"]
```

## 健康与契约

- `GET /healthz`：`{ ok, pid, contractVersion, upstream: { state, ready, port, pid, restarts }, tools }`。
  上游启动失败且重启耗尽时返回 503，broker 会明确报错而不是静默降级。
- `GET /metrics`：转发/本地应答/错误计数、上游重启次数。
- `tools/call windows_capabilities`：suite `contract` 检查读取其中的 `contractVersion`（major 必须为 1）。

## 安全边界

**这个插件把整台机器的操作权交给模型**：`PowerShell`、`Registry`、`FileSystem`、
`Process` 都能产生不可逆副作用。启用前请确认：

- 只在受控机器/测试机上开启；生产机建议用 `tools` 白名单只放观察类工具。
- 代理只绑定 `127.0.0.1`，不对外网开放；上游端口每次随机分配。
- 上游遥测默认关闭（`ANONYMIZED_TELEMETRY=false`）。
- 上游有**控制门**：用户正在操作键鼠时，工具返回 `USER_CONTROL`，空闲约 10 秒后才交给 AI。
  这是上游 0.8.8 的固定行为，PyPI 版没有 `--no-control`；需要可配置策略时要等上游发版或改用 git 源。

## 排障

| 现象 | 处理 |
|---|---|
| `uvx` 不存在 | 安装 uv，或用 `uvxPath` 指到 `uvx.exe` 绝对路径 |
| 首次启动卡住 | 配 `mirror`；日志见 `<logDir>/relay.log` |
| relay 端点被占 | 释放占用端口；端口写死在 patch 与 dsh-mcp-client 的 `url` 两处，改要一起改 |
| 工具列表为空 | 看 `/healthz` 的 `upstream.lastError`；上游未就绪时 dsh 客户端会重连 |
| 调用返回 `USER_CONTROL` | 人不在操作键鼠时重试；或改用 `--tools` 排除输入类工具 |
| 截图返回大图 | `toolCallTimeoutMs` 已设 180s；模型不支持图片时 dsh 会给诊断文本 |

## 开发与测试

```bash
npm test                              # 单元测试（无外部依赖）
DSH_WINDOWS_MCP_E2E=1 npm run test:e2e  # 真机端到端（需 uv + 网络/缓存）
```

端到端会拉起 relay，验证：健康检查、`initialize`、22 个工具（21 上游 + 契约工具）、
`windows_capabilities`、`ControlStatus`。

## 许可

本插件 MIT。上游 windows-mcp 为 MIT，其内置的 UIAutomation 封装为 Apache-2.0；
详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
