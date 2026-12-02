# 性能实测报告（rsp-agent-win）

机器：Windows 10 22H2 (19045)，i5-12400F（无核显），RTX 4060 驱动 580.88
（NVENC API 13.0 < ffmpeg 9.0 所需 13.1 → 自动回退 `h264_mf`），主屏物理
3840x2160（200% 缩放），ffmpeg 9.0.2-full，Node v25.2.1。
方法：`scripts/bench.mjs` 用真实 `RspClient`（rsp 工作台同款客户端）连接被控端，
光标绕中心半径 140 圆 ~30 事件/s 制造画面变化；统计 JPEG 帧间隔、注入往返
（client 侧 sendEvent→ack）、input→frame e2e（注入完成→下一新帧到达）、
H.264 NAL/字节吞吐；服务端分位数取 `GET /stats`。

## 轮次 0：基线（h264 全 4K 直编 + 旧 PowerShell 助手）
| 指标 | 值 |
|---|---|
| 注入往返 client p50 / p90 / p99 | 3.69 / 10.0 / 27.8 ms |
| helper 执行 avg | 3982 us |
| input→frame e2e p50 / p99 | 26 / 200 ms |
| H.264 吞吐 | ~2548 kbps（4K） |
| JPEG 客户端 fps | 5.3 |

## 轮次 1：H.264 降采样 1080p（`h264.maxWidth=1920`）
逻辑坐标保持全分辨率（hello 3840x2160），仅视频降采样 → 操控精度不变。
| 指标 | 值 | 对比基线 |
|---|---|---|
| 注入往返 p50 / p90 / p99 | 2.27 / 4.24 / 12 ms | p99 -57% |
| helper 执行 avg | 1969 us | -51%（4K 编码 CPU 抢占减少） |
| e2e p50 / p99 | 23 / 70 ms | p99 -65% |
| H.264 吞吐 | ~936 kbps | **-63% 带宽** |
| H.264 fps / 帧龄 | 30.9 / 1 ms | 稳定满帧 |
| JPEG 客户端 fps | 7.6 | +43% |

## 轮次 2：编译版 C# 注入助手（A/B，同条件 6s，port 8766）
| 指标 | 旧 PowerShell | 编译 exe | 提升 |
|---|---|---|---|
| 注入往返 p50 | 2.75 ms | **1.23 ms** | 2.2x |
| 注入往返 p90 | 11.28 ms | **2.08 ms** | 5.4x |
| 注入往返 p99 | 23.21 ms | **3.10 ms** | 7.5x |
| helper 执行 avg / p90 | 3204 / 9153 us | **523 / 183 us** | 6x / 50x |
| e2e p50 | ~24-27 ms | ~24-27 ms | 帧主导，持平 |

回退路径也提速：PowerShell 泵（解析/分发/计时下沉内嵌编译 C#）
p50 1.8 ms、helper avg 2057 us（旧 3204 us）。

## 安装实例现状（port 8765，respawn 助手后 5s）
注入往返 p50 1.93 / p90 5.84 / p99 14.06 ms；e2e p50 21.86 / p99 45.86 ms；
H.264 ~1072 kbps、34.2 fps；JPEG 采集 25.3 fps（活跃渲染时去重仅 ~19%）。
运行改进版 PowerShell 泵；`auto` 默认的 exe 快路径在下次宿主启动自动生效
（ESM 模块缓存不随 bundle 开关重载，不重启宿主以免中断会话）。

## 结论与剩余空间（轮次 0–2 时期）
- 操控链路已接近本机极限：SendInput 本身 ~0.2-0.5ms，exe 助手端到端 p50 1.23ms。
- 画面链路瓶颈在 gdigrab 抓屏 + 软件/ MF 编码；e2e p50 ~22-25ms 对 AI 观察足够新鲜。
- 进一步空间（需外部条件）：升级 NVIDIA 驱动 ≥610 启用 NVENC（硬编 4K 低延迟）；
  或 ddagrab(DXGI Duplication) 替代 gdigrab 降低抓屏 CPU；JPEG 通道可改按需抓帧。
- 协议符合性：12/12 集成测试（真实 RspClient 对拍）全过，含 §5.5 断线补 up、
  4001/4003/4004 关闭码、h264 GOP head 起播、MJPEG、鉴权与 503 降级。

---

# 第二阶段：自环极致低延迟优化（2026-11-23）

目标（用户）：本机同时做控制端+被控端，自己操控自己，大量测试，把画面传输与操控
闭环的延迟/性能开销压到最低，零丢帧、稳定，借鉴开源，并用进化算法搜最优配置。

## 关键突破：gpuDirect 纯 GPU 4K 直编（零回读）
- 根因定位：旧管线 `ddagrab → hwdownload → format=bgra → scale`（CPU 软缩放）每帧
  把 4K 纹理从 GPU 回读到系统内存，实测 ~22ms/帧，是同机延迟地板的主因。
- `scale_d3d11`（GPU 缩放）在 ffmpeg 9.0.2 不可用：输出池 BindFlags
  `RT|VIDEO_ENCODER` 触发 `80070057`（参数错误）→ GPU 降分辨率路线放弃。
- 解法：**h264 通道保持原生 4K，ddagrab 纹理直接喂 `h264_mf_hw`（Media Foundation
  硬件编码），全程 D3D11 纹理、零 hwdownload、零 CPU 缩放**。JPEG 通道仍走
  hwdownload+scale 到 1280（AI 观察用小图）。
- NVENC 不可用根因：ffmpeg 9.0 需 NVENC API 13.1，RTX 4060 驱动 580.88 仅暴露 13.0
  （`Required: 13.1 Found: 13.0`，需驱动 ≥610）→ 自动选路落到 `h264_mf_hw`。
- 硬件选路证据化：`lib/hwprobe.mjs` 实测各编码器吞吐/延迟，缓存
  `~/.dsh-rsp-agent/hw-probe.json`（PROBE_VERSION=3）；`h264_mf_hw` 验证
  gpuDirect=true、~54fps。借鉴 Sunshine「DXGI 帧直注册给编码器、零拷贝」思想。

## 零丢帧加固（稳定性，用户硬要求）
- `pipeline.mjs`：所有通道 `-fps_mode passthrough`（删 CFR `-r`）。ddagrab 已限采集
  帧率+dup_frames 补帧，CFR 在时间戳碰撞时丢帧=同机丢帧根因。
- `agent.mjs`：h264 WS 背压上限 2MB→64MB（旧值掐断连接→mid-GOP terminate→重连+IDR
  重放=卡顿丢帧）；全 NAL 顺序发送不丢。`ws.mjs` JPEG 背压 4MB→16MB。
- 控制端 `ui/index.html`：WebCodecs `hardwareAcceleration:'prefer-hardware'`；
  output 回调逐帧立即 `drawImage`+`close`（删 rAF 门控丢帧）；时间戳改动态
  （按真实出帧间隔，取代写死 33333=30fps）。

## 双向同优（控制端+被控端组合，用户 m00890）
- 控制端 `client.mjs`：`_pending` 单槽→Map（seq→promise），多事件流水线在途、按 seq
  匹配 ack（旧单槽串行等 ack，突发 move/click 每个等一个 RTT）。被控端本就并发处理
  +按 seq ack，流水线安全。move 节流 16ms（≤60/s）保留。20 测试 pass。

## 进化算法搜优（用户 m00851）

> 2026-11-26 清理：`scripts/evolve.mjs` 与各 bench/probe 脚本已删除（运行时不引用、不进发布包）。
> 结论已固化在 `lib/pipeline.mjs` 的默认值里；本节保留当时的搜索空间与结果作为出处记录。

- `scripts/evolve.mjs`：遗传算法，8 基因空间（jpegFps/maxWidth/jpegQuality/bitrate/
  gopSeconds/bufMult/mfScenario/mfRateControl），mulberry32 确定性 RNG，精英保留+
  交叉 0.7+变异 0.8；适应度=低延迟+高帧率+零丢帧+可读性。每基因组隔离 run-local+
  时间戳图案窗+JPEG 解码测真实玻璃到玻璃延迟。
- 27 唯一基因组、5 代、seed7 → **最优 fitness 122.43**：
  `{jpegFps:30, maxWidth:1280, jpegQuality:2, bitrateKbps:8000, gopSeconds:1,
  bufMult:2, mfScenario:'video_conference', mfRateControl:'u_vbr'}`。
  video_conference+u_vbr+1s GOP 胜 display_remoting/cbr（硬编下 CBR stuffing 才是
  延迟来源，u_vbr 免填充反而更快）。已落盘为 `pipeline.mjs` DEFAULTS。

## 降压实验（用户 m00990：降采样率/码率降压）
- bitrate 8000→4000→2000 A/B：h264 帧率/延迟几乎不变（56→53fps），**编码器非码率
  瓶颈**（gpuDirect 已零回读、近 60fps 上限）→ 降码率不提帧率。真正杠杆是采样率/
  分辨率，但 4K 纯 GPU 直编已最快，降分辨率反需 CPU scale 回读更慢。维持 8000k/q2。

## JPEG 60fps 极致档（goal③，可用选项）
- 采集/编码无瓶颈：`--jpegfps 60` 实测服务端采集稳 60fps（captured≈660/10s），送达率
  =桌面内容变化率（字节级去重跳过静止重复帧，dupSkipped 378-452）。
- 玻璃到玻璃 p50：15fps≈37ms → 30fps≈33ms → 60fps≈30ms（边际收益递减，CPU ~2 核@60）。
- GA 适应度（延迟+帧率+零丢帧+可读性综合）选 **30fps/q2 为默认最优**；60fps 极致档保留
  为显式选项：插件 config `jpegFps: 60` 或 `run-local.mjs --jpegfps 60`。

## 最终干净基准（独占无竞争，gpuDirect 4K + 进化默认）
| 指标 | 优化前（竞争/旧） | 优化后（独占干净） |
|---|---|---|
| 玻璃到玻璃 JPEG p50/p90/p99 | 37 / — / — ms | **18 / 31 / 37 ms**（n357，invalid 0） |
| JPEG 帧率 | ~20fps（竞争） | **30fps**（interval p50 32ms） |
| h264 帧率 / interval p50/p99 | 44fps / 30ms（竞争） | **57fps / 17 / 42 ms** |
| 闭环 click→可见 p50/p90/p99 | 72–88 / 927（离群）ms | **103 / 139 / 195 ms**（n18，无离群） |
| 30s 稳定性 >200ms 间隙 | 有 | **JPEG/h264 均 0** |
| 注入往返 helper p50 | — | ~1.2ms（exe 助手） |

闭环说明：click→可见变化 p50≈103ms = 注入(~1ms)+图案窗 WinForms 重绘调度+采集
帧间隔(~32ms)+JPEG 编码传输(~18ms)+解码读像素。p99 195ms 无离群，链路稳定。
（早期 p90=927/1846 离群是基准 click 未先 move 定位的光标竞态伪影，已在
bench-loop 加 move→settle→click 修复，非传输问题。）

## ⚠️ 同机多 agent 竞争教训（稳定性关键）
本机 GPU 的 DXGI Desktop Duplication 并发槽有限。同时跑多个采集 agent（生产
8765 + standalone 8766 + bench 8767）会耗尽 duplication 槽 → ddagrab 失败回退
gdigrab（CPU 抓屏），且多路 GPU videoencode 竞争 → 帧率崩到 3fps、延迟 276ms、
大量 >200ms 间隙。**干净基准/部署必须保证同一时刻只有一个 agent 在采集**：
- 测基准前断开所有 workbench viewer（`POST /api/disconnect {session}`），等 4s
  grace 让生产/standalone 采集停止（ffmpeg 退出），再独占跑 bench-loop。
- 部署使用时只让一个优化版 agent 带 viewer；旧生产 agent 无 viewer 即 idle。

## 单采集 split 扇出实验（goal①，结论：不采纳，双进程更优）
假设：一次 ddagrab 4K 采集经 `split=2` 同时喂 JPEG（hwdownload+scale+mjpeg→stdout）
与 h264（D3D11 纹理直入 h264_mf_hw→Windows 命名管道），省一半 DXGI duplication 槽。
`scripts/split-probe.mjs` 实测（命名管道需 `-y`；setpts=N/fps/TB 再生时间戳消 duplicate-dts）：
- **split 把两分支耦合到同一帧时钟**：慢的 JPEG 分支（回读+缩放+mjpeg ~34fps）背压
  共享 ddagrab，把 h264 分支也压到 ~34fps（capfps 60/120 均如此）。
- 独立双进程 gpuDirect h264 达 57fps。**split 反而降帧率 40%**，仅当两分支等速时才划算。
- 结论：保留独立双进程架构（gpuDirect 零回读已使 h264 采集近零 CPU，split 省的 CPU
  有限，却牺牲帧率）。此实验作为「为何不合并采集」的实证留档。

## 部署状态（2026-11-23 02:50 更新：宿主内新代码 fiber 已生效）
- 优化代码全部落盘 + 13（agent）/20（workbench）测试 pass；隔离实例端到端验证。
- **突破：配置真变更触发宿主加载新模块世代，无需重启**。改 `profiles/desktop/
  cordis.patch.yml` 的 rsp-agent-win `config.port`（8765→8799→8798）后，config-watch
  自动 reload，宿主内 spawn 新 fiber 加载当前仓库代码：`/info` 确认 encoder=h264_mf_hw、
  gpuDirect=true、h264Fps=60、screen.fps=30。（推翻早先「必须重启」结论——enable/disable
  开关因 config 未变不触发重 eval，真 config 变更才触发。）
- **修复 index.js h264Fps 显式钉死 bug**：原 `h264Fps: config.h264Fps ?? D.h264Fps` 恒传
  30 → CaptureEngine 视为显式钉死、拒绝 gpuDirect 验证后抬到 60。改 `h264Fps: config.h264Fps`
  （未钉死传 undefined）。8798 fiber 验证 h264Fps=60 生效。
- **当前生产 = 宿主内新代码 fiber 8798**：workbench 规范目标 `local-win` 已重绑到 8798
  （vault.active=local-win，__default__ 与本会话均指向它；local-win2 为同址别名）。
  实测 viewers=2、source=ddagrab、encoder=h264_mf_hw、gpuDirect=true、h264Fps=60、
  jpeg.fps≈64/h264.fps≈67（EMA，含 dup 补帧）、lastFrameAgeMs jpeg 24/h264 4，
  恰好 2 个 ffmpeg 子进程（parent=宿主 37228）。抓帧 1280x720 清晰（deploy-frame-8798.jpg）。
  standalone 8766 已停（job_kill）消除竞争。
- **fiber 泄漏（平台问题）**：config 变更 spawn 新 fiber 但旧 fiber 不退——8765（旧代码
  libx264）、8799（新代码 h264Fps30）仍 idle LISTENING（无 viewer 不烧 CPU，仅占端口）。
  彻底回收需宿主重启。patch 的 port 已写回 8765：下次宿主自然重启后新代码直接落 8765
  （goal 原位）；本次变更 spawn 的 fiber 会 EADDRINUSE 失败（预期无害），8798 继续服务。
- 已清理冲突覆盖（原 jpegFps15/q5/55pin → 对齐 GA 最优 jpegFps30/q2/不钉死 h264Fps）。

## 第三阶段：逼近原生（2026-11-23 09:00，用户 m01484「延迟降到几乎和原生接近」）
**H.264 真·玻璃到玻璃首测**（bench-loop 新增持久 h264 解码器：NAL 直写 ffmpeg stdin→
gray 原生 4K→读时间戳条，内容时间匹配法不受软解积压偏置；数据
bench-loop-result-jpeg30.json / bench-loop-result-jpeg60.json）：
| 指标 | JPEG30 组 | JPEG60 组 |
|---|---|---|
| **h264 玻璃到玻璃 p50/p90/p99** | **11 / 30 / 53 ms**（n528） | 11 / 30 / 70 ms（n580） |
| JPEG 玻璃到玻璃 p50/p90/p99 | 25 / 41 / 58（n291） | 25 / 38 / 49（n305） |
| 闭环 click→可见 p50/p90/p99 | 111 / 140 / 316（n16） | 126 / 164 / 282（n16） |
| 稳定性 >200ms 间隙 jpeg/h264 | 0 / 0 | 0 / 0 |
- **h264 p50=11ms < 一个 60Hz 刷新帧（16.7ms）→ 视频通路已贴原生地板**。
- 闭环含脚本 60ms 光标稳定等待，**纯 click→可见 ≈50–65ms**（≈3 帧）。
- **60fps JPEG 不采纳**：两组实际交付均 ~22–26fps、dupSkipped=0——瓶颈在上游新内容
  速率而非 jpegfps 上限；60fps 反抬 h264 p99（53→70，CPU 竞争）。维持 30fps。
- **客户端低延迟呈现**：ui/index.html h264 画布改 `getContext('2d',{desynchronized:true})`
  （低延迟画布，绕过合成器 vsync 排队、允许 tearing），砍掉浏览器呈现相位等待。
  workbench 是 Junction→源码，static 按请求读盘，刷新页面即生效（已验证 served ui 含改动）。
- **物理地板分析**（显示器实测 RTX4060 3840x2160@60Hz，MaxRefreshRate=60）：
  采集相位等待均值 8.3ms + 硬编 ~2–3ms + loopback ~0.3ms + 硬解 ~2–3ms ≈ 11–15ms
  → 实测 11ms 即地板。闭环地板 = 应用重绘 + 采集≤1帧 + 编解码 + 呈现≤1帧 ≈ 40–50ms
  → 实测纯闭环 50–65ms 已近地板。**再往下只能靠 >60Hz 显示器（本机不支持）或原生
  客户端立即呈现（浏览器合成器不可绕过）；60Hz 浏览器采集管线无法低于 ~1 帧。**
-  viewer UI 为纯观察层（无人类鼠标操控 handler，输入走 rsp_* 工具）→ 客户端光标
  预测（Moonlight/RustDesk 思路）暂无适用面；若未来加人类操控层可再上。
- 生产 viewer 实为 3 个（__default__、session-ead3cb00、session-a8605796=activeSession）；
  测前全断清竞争、测后全恢复，8798 viewers=3 正常。

## 第四阶段：最少资源 + 最稳定传输（2026-11-23 10:20，用户 m01556/m01586，GA v2 驱动）
目标：零丢帧前提下把 CPU/GPU/内存压到最低、传输最稳，并用进化算法搜客观指标最优迭代版。
**资源基线（优化前，3s 采样，12 逻辑核）**：JPEG 通道 ffmpeg **CPU ~2.07 核** ws226MB
（4K hwdownload+scale+mjpeg 常烧，资源大头）；h264 gpuDirect ffmpeg 仅 4.2% ws103MB。
**两个新基因（capture.mjs）**：
- `jpegIdleFps`（自适应 JPEG 空闲档）：h264 有 viewer（人看 GPU 通路）时 JPEG 降到 idle
  fps，省 ~2 核 4K 回读；h264 无 viewer（纯 AI 观察）回满 jpegFps。切换=respawn jpeg
  ffmpeg（罕见过渡，保留 ch.last 供晚到者）。`_jpegEffectiveFps/_adaptJpeg`，subscribe
  h264 join/leave 触发。
- `watchdogMs`（停滞看门狗）：有 viewer 但通道无输出超阈值→kill 重启自愈（ddagrab
  dup_frames 保证静止桌面也有帧到达，lastArrival 判停有效）。健康时零触发=零成本安全网。
**GA v2（evolve.mjs，11 基因含 jpegIdleFps/gpuDirectFps/watchdogMs，30 基因组 5 代 seed11，
fitness 232.95）**：适应度= h264 真延迟 + JPEG 延迟 + 帧率 + 零间隙重权 + **资源项
（CPU 核数/GPU/内存）**。最优 genome：jpegFps60/jpegIdleFps10/maxWidth1920/jpegQuality5/
bitrate2000/gop0.5/bufMult2/video_conference/ld_vbr/gpuDirectFps60。watchdogMs GA 漂移到 0
（短窗无停滞时 0 与 3000 同分）→生产保留 3000 作安全网。结果 evolve-result-v2.json。
**空闲档省 CPU 实锤**：idle=10 基因组 0.5–0.8 核 vs idle=0/30 基因组 1.8–2.2 核。
**最终干净基准（独占，满帧 JPEG，全局热键闭环）**：
| 指标 | 数值 |
|---|---|
| h264 玻璃到玻璃 p50/p90/p99 | **10 / 28 / 45 ms**（n391） |
| JPEG 玻璃到玻璃 p50/p90/p99 | **21 / 36 / 47 ms**（n266） |
| 闭环（全局热键）p50/p90/p99 | **58 / 95 / 157 ms**（n18 无离群） |
| h264 帧率 / interval p50 | 55fps / 16ms |
| 25s 稳定性 >200ms 间隙 | **0 / 0** |
**资源前后对比（ffmpeg 通道，viewers 在挂、idle 档生效）**：
| 指标 | 优化前 | 优化后（GA v2 + idle 档） |
|---|---|---|
| JPEG+h264 ffmpeg CPU | ~2.1 核 | **0.58 核**（−72%） |
| ffmpeg 工作集 | ~329MB | 391MB（JPEG 1920 更清晰，略增） |
| 看门狗重启 | — | 0（60s 长稳） |
**部署**：port 8798→8797 + 新基因写 cordis.patch.yml 触发新模块世代；8797 /info
encoder=h264_mf_hw、gpuDirect=true、h264Fps=60、jpegIdleFps=10、watchdogMs=3000；
workbench local-win 重绑 8797，3 viewer 恢复；60s 长稳 watchdogRestarts=0、h264 ~60fps、
JPEG idle 档 lastFrameAge 94ms。resource-after-v2.json 存证。
**闭环测量改全局热键**：图案窗加 RegisterHotKey 全局 Space 热键翻转方块（免疫鼠标坐标/
DPI/虚拟显示/焦点抢占）；bench-loop 闭环改注入 key Space。
**输入坐标环境性 caveat（非本轮目标，已定性不修）**：本机有 ToDesk 远程进程 + Oray/Todesk
虚拟显示适配器，SendInput MOUSEEVENTF_VIRTUALDESK 归一化跨虚拟显示器致鼠标落点错乱
（闭环 click 曾 n=0 根因）。in-process PMv2 vw=3840 曾证正确。已重编干净 x64 PMv2 exe
（删调试日志）re-stage；鼠标坐标错乱属虚拟显示+DPI 环境复杂性，与资源+稳定性无关。