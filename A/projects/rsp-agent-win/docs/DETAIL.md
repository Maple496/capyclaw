# RSP Agent (Windows) — 设计与使用细节

## 它是什么
一个 DSH host 插件，把本机变成 **RSP/1 被控端**。启用后运行一个独立的
HTTP+WebSocket 服务（默认 `127.0.0.1:8765`），任何 rsp/1 控制端（包括本会话的
`rsp_*` 工具）都能：观察实时屏幕帧、注入鼠标/键盘/文本。本机可同时作为控制端
连自己，形成 computer-use 自控闭环。

## 架构（零运行时依赖）
```
index.js (cordis apply)
  ├─ lib/input.mjs   InputEngine  ── spawn ─> lib/RspInputHost.exe (编译C#, 默认)
  │                                    └─回退─> lib/input-helper.ps1 (PowerShell 泵)
  ├─ lib/capture.mjs CaptureEngine ── spawn ──> ffmpeg (JPEG 通道 / H.264 通道)
  └─ lib/agent.mjs   createAgent  ── node:http + lib/ws.mjs (手写 RFC6455)
        └─ lib/protocol.mjs  §5 校验 + token 解析
```
- **画面只读、操控只写**：screen 通道只发帧；control 通道只收事件。
- **懒启动**：采集进程在有观众时才起，最后一个观众离开 `graceMs`(4s) 后停。
- **静止去重**：JPEG 帧字节相同则跳过，`heartbeatMs`(5s) 心跳保活。
- **H.264 起播**：缓存最近 SPS/PPS/IDR（GOP head），新观众立即收到关键帧。
- **慢观众保护**：JPEG 背压超限丢帧；H.264 背压超限断开（重连取新 GOP，避免花屏）。

## 注入引擎（低延迟关键）
两条实现，`input.helper` 选择（`auto` 默认 / `exe` / `powershell`）：
- **编译版 exe（首选）**：`lib/input-host.cs` 用 .NET Framework csc
  （`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /optimize+
  /r:System.Web.Extensions.dll`）编译为 `lib/RspInputHost.exe`，随包发布。
  JSON 解析用 `JavaScriptSerializer`，无 PowerShell 运行时开销。
  重编译命令见上；exe 启动失败时 auto 模式自动回退 PowerShell。
- **PowerShell 泵（回退）**：`input-helper.ps1` 内嵌同一份 C#（`RspInput` +
  `RspHost.Handle`），解析/分发/计时全在编译 C# 内完成，PowerShell 只做
  stdin/stdout 泵；比旧版逐事件 `ConvertFrom-Json` 快约 1.5x。
共同语义：
- `SetProcessDpiAwarenessContext(-4)` PerMonitorV2，物理像素坐标。
- 鼠标 `SendInput` ABSOLUTE|VIRTUALDESK，归一化 0..65535；`up` 不移动光标
  （避免 §5.5 断线补 up 时光标跳到 0,0）；`click`=move+down+up 一次提交。
- 键盘 DOM `code`→VK+extended 标志；文本 `KEYEVENTF_UNICODE` 每 UTF-16 码元 down+up。
- stdin/stdout JSON 行，按 `id` 关联；node 侧实测注入往返延迟分位数（/stats）。
- 助手崩溃自动 1s 重启（重启即加载磁盘上的新助手实现）。
实测（i5-12400F，本机 4K 主屏，光标圆负载 6s）：exe 注入往返 p50 1.23ms /
p99 3.1ms、helper 执行 avg 523us；PowerShell 泵 p50 1.8ms、helper avg 2057us；
旧 PowerShell 逐事件解析 p50 2.75ms / p99 23.2ms、helper avg 3204us。

## 采集
- 区域钉住主屏（`-video_size WxH -offset_x 0 -offset_y 0`），防虚拟显卡扩大桌面。
- JPEG：`gdigrab → scale=maxWidth:-2 → mjpeg q=4 → image2pipe`，按 FFD8/FFD9 切帧。
- H.264：`gdigrab → scale=min(iw,h264MaxWidth):-2 → 编码器 → annexb pipe`，
  编码器自动探测 `nvenc→amf→qsv→mf→libx264`（真实试编 5 帧确认）。本机 NVENC 因
  驱动 API 版本不可用（需 ≥610.00），回退 `h264_mf`。H.264 默认降采样到 1080p
  （`h264.maxWidth`=1920）：4K 直编时 e2e p99 ~200ms、~2.5Mbps；降采样后
  p99 ~70ms、~1Mbps（-63% 带宽），逻辑坐标仍为全分辨率，操控精度不受影响。

## 鉴权与令牌
token 走 `?token=` 或 `Authorization: Bearer`。首次启动随机生成
（`crypto.randomBytes(24).base64url`），持久化于 `hostDir/agent.json`
（默认 `~/.dsh-rsp-agent/agent.json`，沿用 rsp 套件 hostDir 约定）。
失败：HTTP 401 / WS 握手后 close 4001。操控禁用：WS 4003 / POST 403。

## 自控闭环步骤
1. 安装启用插件（plugin_manager install_bundle 本目录）。
2. 读 `~/.dsh-rsp-agent/agent.json` 取 token。
3. `rsp_connect host=127.0.0.1 port=8765 token=<token>`。
4. `rsp_screen` 观察 → `rsp_mouse/rsp_key/rsp_text` 操控 → `rsp_screen fresh` 验证。

## 性能诊断与优化
`GET /stats?token=` 返回：注入往返 p50/p90/p99/max、助手内部执行 us、采集 fps、
去重数、H.264 NAL/字节、编码器、观众数、`input.helper` 当前实现。
`scripts/bench.mjs` 用真实 RspClient 测帧间隔抖动与注入往返，驱动迭代优化
（更快操控 / 更稳画面 / 更低延迟）。已落地的两轮优化与实测：
1. H.264 降采样 1080p：e2e（注入→新帧到达）p99 200→70ms，带宽 -63%。
2. 编译版 C# 注入助手：注入往返 p50 2.75→1.23ms、p99 23.2→3.1ms，
   helper 执行 p90 9153→183us。
安装实例当前运行改进版 PowerShell 泵（p50 ~1.9ms）；exe 快路径在下次宿主
启动时自动生效（ESM 模块缓存不随 bundle 开关重载）。

## 限制
- 仅 Windows（SendInput + gdigrab）。单主屏逻辑坐标。
- H.264 需 ffmpeg 与可用编码器；无则仅 JPEG。
- 控制端坐标上线为逻辑点（hello width/height），帧像素→逻辑换算在控制端工具层。
