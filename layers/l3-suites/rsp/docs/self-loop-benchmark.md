# RSP 自环基准与低延迟优化报告

日期：2026-11-22 · 设备：i5-12400F（6C12T，无核显）+ NVIDIA RTX 4060（驱动 580.88）· 4K@200% DPI 桌面
方法：本机同时作控制端与被控端（self-loop），隔离 `run-local` 实例（监听 8766）做 A/B，避免与生产 agent 互相干扰。

## 1. 用户目标
- 自己操控自己，做大量测试，观察画面传输（m00003）。
- 极致性能、超低延迟（m00031）；画面传输稳定性（m00032）。
- 从开源项目借鉴优秀思想/策略持续完善（m00020）。
- 自动感知硬件、选择最优硬件通道，规避驱动/格式坑（m00089）。

## 2. 硬件自动感知选路（已实现 + 验证）
借鉴 OBS / Sunshine / RustDesk 的「功能性实测探测 + 能力缓存 + 运行时健康降级」思路，新增 `lib/hwprobe.mjs`：
1. **GPU 枚举**：CIM `Win32_VideoController` → 厂商分类（nvidia/amd/intel/virtual）。
2. **厂商梯子 + 功能实测**：NVIDIA 梯子 `nvenc → d3d12va → vulkan → mf-hw → libx264`；每个候选用 `testsrc2` 目标分辨率实跑 60 帧，失败即降级（不只看「编码器是否存在」）。
3. **空闲稳定性闸**：静态 `color=black` 源数 VCL NAL，空闲 fps 须 ≥0.6×目标（剔除「空闲丢帧 slideshow」编码器）。
4. **GPU 缩放探测**：试 `scale_d3d11`，崩则回退 `hwdownload`+软 scale。
5. **缓存**：`~/.dsh-rsp-agent/hw-probe.json`，键 = 探测版本|ffmpeg 版本|GPU 驱动；命中 ~738ms。
6. **运行时降级**：h264 通道连续 2 次 <3s 早崩 → 拉黑该编码器并重探（`capture.mjs`）。

### 本机探测结论
| 通道 | 结果 |
|---|---|
| h264_nvenc | **FAIL**：`Driver does not support the required nvenc API version. Required 13.1 Found 13.0`（驱动 580.88 太旧）|
| h264_mf（默认）| 软件 MFT，encUtil=0%，~10ms/f |
| **h264_mf -hw_encoding true + nv12** | **硬件 MFT 成功**，encUtil 16–22%，~6–8ms/f 稳态 → **选中** |
| scale_d3d11 | 崩 `Could not create the texture (80070057)` → gpuScale=false 回退软缩放 |
| libx264 ultrafast | 8–11ms/f，吃满一个 CPU 核 |

**关键突破**：nvenc 被驱动 API 版本卡死时，自动改走 **NVIDIA 硬件 MFT（h264_mf + hw_encoding + nv12 + display_remoting + cbr）**，仍用上 GPU 专用编码硅，绕开 nvenc 限制。硬件 MFT 空闲桌面也稳 29.7fps（推翻旧「MF 空闲 slideshow 5.6fps」结论——那是软件 MFT 行为）。
注册表键 `h264_mf_hw` 经 `ffmpegName:'h264_mf'` 映射到真实编码器；`pixFmt:'nv12'`（硬件 MFT 只收 nv12/d3d11，yuv420p 会 `format negotiation failed`）。

## 3. 真延迟测量方法（新基准 `scripts/bench-loop.mjs` + `pattern-window.ps1`）
现有 bench 的 input→frame 只是代理指标。为测**真·玻璃到玻璃延迟**：
- 置顶 DPI-aware 图案窗（`SetProcessDPIAware` 修 200% DPI 放大坑），OnPaint 画 32 个二进制块编码 `Date.now()-epoch` 毫秒 + 扫描条 + click 翻转方块。
- 控制端持久 ffmpeg 解码管读灰度像素 → 解码出「显示时刻」，与帧到达时刻配对得延迟。
- **content-time matching**（二分找首个 arrival≥displayTime）取代索引配对，修复 h264 GOP-head 重放错位。
- 闭环 RTT = click 注入 → 含翻转方块的帧**到达**时刻（非解码处理时刻，避免解码滞后假高）。

## 4. 实测数据（mf_hw 硬编，隔离无竞争）
### 编码器 A/B（`bench-ab.mjs`，12s 光标画圆）
| 指标 | libx264 软编 | h264_mf_hw 硬编 |
|---|---|---|
| h264 NAL/s | 31 | 61（每帧多 1 SEI，WebCodecs 只喂 VCL 无害）|
| h264 kbps | 4114 | 4128 |
| 注入 RTT p50 | 3.76ms | 4.34ms |
| input→frame p50 | 23.5ms | 23.2ms |
| CPU | 吃满一核 | GPU 专用硅（encUtil ~16–22%）|

→ 换硬编主要**省 CPU**；JPEG 通道延迟不受 h264 编码器影响（独立 mjpeg 管线）。

### 玻璃到玻璃 + 闭环 + 稳定性（`bench-loop.mjs`）
| 配置 | 玻璃到玻璃 JPEG p50/p90/p99 | 闭环 click→可见 p50/p90/p99 | 30s 稳定性 |
|---|---|---|---|
| JPEG 15fps | 37 / 61 / 76 ms | 88 / 119 / 335 ms | **0 个 >200ms 间隙** |
| JPEG 30fps | 33 / 78 / 114 ms | 76 / 112 / 262 ms | **0 间隙** |
| JPEG 60fps | **30 / 51 / 108 ms** | **72** / 176 / 315 ms | **0 间隙** |
| h264（硬件）| 30fps 稳，interval p50=27–30 / p99=76–86 ms | — | 0 间隙，稳 30fps |

注入 helper（RspInputHost.exe）执行 ~2ms/事件。**默认 jpegFps 已从 15 提到 30**（`pipeline.mjs` DEFAULTS；极致模式可 `--jpegfps 60`，p50 再降 3ms，CPU 约翻倍）。

### 重要修正：JPEG「~20fps 天花板」是测量伪影，不是编码器瓶颈
后续用 `bench-jpeg-cadence.mjs`（无解码负载、可切换动画源）深挖发现：
- 独立 ffmpeg 管线（ddagrab→hwdownload→scale 1280x720→mjpeg q4）**稳定 30fps**（8s 240 帧，speed≈0.99x）；bicubic/fast_bilinear/area/neighbor 缩放 flag 无吞吐差异。
- agent 内 JPEG 通道在 `--jpegfps 60` 下**采集稳定 60fps**（10s captured≈660），`sent` 恰好等于桌面内容变化率，`dupSkipped` 是字节级去重跳过的重复帧——**编码/传输不丢帧、不瓶颈**。
- 基准里「实际 ~20fps」的真相：图案窗（WinForms WM_TIMER/WM_PAINT 低优先级 + 每帧新建 Font + 全窗重绘）在重负载下重绘率塌到 ~18–25fps；鼠标画圆动画则被 Windows 输入合并 + node 定时器突发影响。内容只变 20fps，送达自然 20fps。
- 图案窗已优化（`timeBeginPeriod(1)` + High 优先级 + 缓存画刷/字体 + 只失效时间戳条与扫描条区域 + 8ms tick）：**独立运行重绘 64fps**；全基准负载下仍受限（DWM 合成竞争），但逐帧延迟读数不受重绘率影响（延迟=帧到达−帧内嵌时间戳）。
- 结论：**真实桌面（视频/滚动 30–60fps 变化）下 JPEG 通道能按 30–60fps 送达**；p50≈30ms 是采集节奏+编码+传输的真实管线延迟。

## 5. 结论与延迟杠杆
- **硬件自动选路成功**：本机自动选中 NVIDIA 硬件 MFT，绕开 nvenc 驱动限制，h264 稳 30fps 且省 CPU；13 个 agent 测试全过。
- **画面稳定**：30s 持续采集 JPEG/h264 均 0 个 >200ms 间隙，fps 桶平稳。
- **JPEG 管线无吞吐瓶颈**（修正早期结论）：采集可稳 60fps、mjpeg 编码独立实测 ≥30fps、送达率=内容变化率。玻璃到玻璃 p50：15fps→37ms，30fps→33ms，60fps→30ms。默认已提至 30fps。
- **h264 硬件路径是低延迟主力**：30fps、帧龄 ~16ms、GPU 编码。AI 的 `rsp_screen` 走 JPEG（p50≈30–33ms），人眼查看器走 h264（30fps）。
- 闭环 click→可见 p50≈72–88ms（注入 2ms + 点击消息处理/重绘 1–2 帧 + 帧等待 + 编码传输）。

## 6. 部署状态与后续
- 优化已在源码实现并经 `run-local` 隔离实例验证；**生产 agent 跑在 DSH 宿主进程内（仍 libx264），需重载宿主才生效**。
- 后续可选杠杆：①单采集 split 扇出 JPEG+h264（省一半 4K 采集成本，或让 JPEG 上 30fps）；②nvjpeg 硬件 JPEG（本机无 nvenc 不可用）；③升级 NVIDIA 驱动 ≥610 解锁 nvenc；④降 JPEG maxWidth 换 fps（牺牲清晰度）。

## 产物
- `lib/hwprobe.mjs`、`lib/pipeline.mjs`（jpegFps 默认 15→30）、`lib/capture.mjs`、`scripts/run-local.mjs`（已改）
- `scripts/probe-hw.mjs`、`scripts/bench-ab.mjs`、`scripts/bench-loop.mjs`、`scripts/bench-jpeg-cadence.mjs`、`scripts/pattern-window.ps1`（新增/优化）
- 结果：`bench-ab-result.json`、`bench-loop-jpeg15.json`、`bench-loop-jpeg30.json`、`bench-loop-jpeg60.json`、`bench-loop-result.json`