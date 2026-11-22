# RSP 实时画面方案（ToDesk 级低延迟）

> 配套 `reference/realtime-encoder.mjs`（可运行的开源核心提取）与 `reference/bench-realtime.mjs`（基准）。
> 控制端（`workbench/`）已内置 H.264 增量通道与浏览器硬解查看器，被控端升级后即插即用。

## 1. 瓶颈诊断（实测，非猜测）

同一台被控机、同样 1920×1080：

| 指标 | 现状 RSP/1 JPEG 通道 | 开源核心（持久采集 + 硬件 H.264） |
|---|---|---|
| 有效帧率 | **1.4 fps** | **25.8 fps**（目标 30） |
| 帧间隔 p50 | **623 ms** | **18 ms** |
| 帧间隔 p90 | 799 ms | 93 ms |
| 单帧体积 | ~300 KB JPEG | ~18 KB 平均（3.8 Mbps @ 26fps） |

现状慢的根因在**被控端采集/编码**：每帧临时抓屏 + 软件 JPEG，单帧 ~0.6–0.8 s；
`hello.fps=15` 只是上限声明，实际达不到。网络与控制端转发不是瓶颈（局域网 <1 ms）。

ToDesk/Parsec/RustDesk 之所以"实时"，靠的是四件事，缺一不可：
1. **持久采集流**（不每帧 spawn 抓屏进程）：macOS ScreenCaptureKit / Windows DXGI Desktop Duplication / Linux PipeWire；
2. **硬件视频编码**（H.264/HEVC，GPU/媒体引擎）：VideoToolbox / NVENC / AMF / QSV / MediaFoundation；
3. **低延迟传输**（WebRTC/UDP 或 TCP 直推，帧间增量而非整帧 JPEG）；
4. **接收端硬件解码**（浏览器 WebCodecs / 原生解码器）。

## 2. 开源核心映射与许可证

| 项目 | 许可证 | 可提取的核心 | 用法 |
|---|---|---|---|
| **FFmpeg / libavcodec** | LGPL | 持久采集（avfoundation/gdigrab/x11grab）+ 硬件编码（h264_videotoolbox/nvenc/amf/qsv/mf）+ Annex-B 输出 | **独立进程**调用或动态链接，合规 |
| **libwebrtc** | BSD | 端到端低延迟传输 + 浏览器免费硬解 | 可选终极形态（信令+NAT 穿透较重） |
| RustDesk | AGPL | 架构参考（采集/编码/传输分层） | **仅参考，不链接**（AGPL 传染） |
| Sunshine + moonlight-common-c | GPL | GameStream 协议参考 | 仅参考 |
| OBS | GPL | 采集/编码管线参考 | 仅参考 |
| noVNC / TigerVNC + macOS 内置 VNC | GPL / 系统 | 零代码兜底 | 非 ToDesk 级，仅应急 |

本方案选 **FFmpeg 独立进程** 作为编码载体：许可证干净（LGPL，进程隔离）、跨平台、
硬件编码器开箱即用，且输出标准 Annex-B H.264，浏览器 WebCodecs 可直接硬解。

## 3. RSP/1 增量设计（不破坏冻结字段）

依据规范 §7.3「主版本内可新增端点」、§7.6「未来格式以新 format 值增量引入」：

- 新增 **`WS /screen.h264.ws`**（画面通道第二传输）：
  - 升级后先 TEXT hello：`{protocol:"rsp/1",kind:"hello",format:"h264",width,height,fps}`；
  - 之后每条 BINARY = 一个 Annex-B NAL（SPS/PPS/IDR/P…），无信封；
  - 新观众连接时先补发最近 SPS/PPS/IDR（GOP head）保证立即起播；
  - 鉴权/关闭码复用 §1/§6（4001/1001/1011）。
- `GET /info` 可**新增可选字段** `screen.codecs:["jpeg","h264"]`（旧控制端忽略未知字段，合规）。
- 旧 `GET /screen`、`WS /screen.ws`（JPEG）**保持不变**，作为兜底/降级。
- 控制端不支持 h264 时自动回退 JPEG；被控端不提供 h264 时控制端 `h264State=unsupported`，不致命。

## 4. 控制端已就绪（本仓库）

- `workbench/lib/client.mjs`：`_openH264()` 常驻连接 `/screen.h264.ws`，解析 hello、
  缓存 SPS/PPS/IDR head（规范顺序 7,8,5）、`emit('h264', nal)`；`status().h264/h264State/h264Hello`。
- `workbench/lib/workbench.mjs`：`GET /api/screen.h264` 以 **HTTP chunked** 转发上游 Annex-B
  （共享 webServer 不便做 WS upgrade，故用 chunked；令牌留服务端），先写 head 再写 live。
- `workbench/ui/index.html`：优先 H.264 层 —— `fetch` ReadableStream 切 Annex-B →
  由 SPS/PPS 组 avcC description → `VideoDecoder.configure({codec:'avc1.…',optimizeForLatency:true})` →
  AVCC chunk 解码 → canvas rAF 渲染；左下角显示 `H.264 Nfps`。无 WebCodecs/无 h264 时回退 MJPEG+快照双层。
- 测试 `workbench/test/h264.test.mjs`：503 回退、代理 head+live 字节级一致、hello/head 缓存。

## 5. 被控端 drop-in（Mac 会话负责）

两条路线，任选其一，均只需**新增** `/screen.h264.ws`，不动现有 JPEG：

**A. 原生（最优，ToDesk 同构）**：ScreenCaptureKit 持久帧流 → VideoToolbox 硬编 H.264
（`kVTCompressionPropertyKey_RealTime=true`、`AllowFrameReordering=false`、GOP≈2×fps）→ Annex-B 推 WS。

**B. FFmpeg（最快落地，本参考实现即此）**：
```sh
ffmpeg -f avfoundation -framerate 30 -i "1:none" \
  -c:v h264_videotoolbox -realtime 1 -b:v 4000k -g 60 -bf 0 -pix_fmt yuv420p -f h264 pipe:1
```
把 stdout 的 Annex-B 按 NAL 切分广播到 `/screen.h264.ws`（见 `reference/realtime-encoder.mjs`，
把 `captureArgs` 的 platform 设为 darwin 即可）。Windows 用 `gdigrab`/DXGI + `h264_nvenc/amf/qsv/mf`。

## 6. 运行与验证

```sh
# 基准（本机 Windows，真实桌面采集）：证明 ~26fps / p50 18ms
node reference/bench-realtime.mjs 30 5 gdigrab
# 合成源（无需桌面）：
node reference/bench-realtime.mjs 30 5 testsrc
# 控制端单元/集成（含 h264）：
cd workbench && node --test --test-isolation=none test/*.test.mjs
```

启用后查看器自动切到 H.264 层（左下 `H.264 Nfps`）；`rsp_screen` 抓帧仍走 JPEG 兜底，AI 操控坐标不受影响。

## 7. 合规与安全

- FFmpeg 以独立进程调用，LGPL 合规；不链接 AGPL/GPL 代码（RustDesk/Sunshine/OBS 仅架构参考）。
- 令牌仍只存服务端；`/api/screen.h264` 与 MJPEG 代理一样不下发令牌。
- 公网部署仍须前置 TLS（规范 §1）；H.264 不改变鉴权模型。
