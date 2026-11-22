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

## 结论与剩余空间
- 操控链路已接近本机极限：SendInput 本身 ~0.2-0.5ms，exe 助手端到端 p50 1.23ms。
- 画面链路瓶颈在 gdigrab 抓屏 + 软件/ MF 编码；e2e p50 ~22-25ms 对 AI 观察足够新鲜。
- 进一步空间（需外部条件）：升级 NVIDIA 驱动 ≥610 启用 NVENC（硬编 4K 低延迟）；
  或 ddagrab(DXGI Duplication) 替代 gdigrab 降低抓屏 CPU；JPEG 通道可改按需抓帧。
- 协议符合性：12/12 集成测试（真实 RspClient 对拍）全过，含 §5.5 断线补 up、
  4001/4003/4004 关闭码、h264 GOP head 起播、MJPEG、鉴权与 503 降级。