# rsp 借鉴落地方案：crossdesk + billd-desk（2026-11-23）

> 来源仓库已下载至工作区 `research/`：crossdesk-mcp（GPL-3.0-only）、billd-desk-main + billd-desk-server-main（MIT）、billd-desk-flutter（纯文档仓库，无源码）。
> 四份子报告（含精确源码路径/行号）：`research/crossdesk-analysis.md`、`research/billd-desk-analysis.md`、`research/billd-desk-latency.md`、`research/platform-matrix.md`。本文是整合决策稿。

## 0. 总判断与许可证纪律

- **rsp 的传输层已经领先**：LAN 玻璃到玻璃 p50≈30ms、闭环 click→可见 72–88ms、hwprobe 主动功能实测选路、seq/ack 有序控制+断开补 key-up。crossdesk 多一层 ICE/SRTP/信令开销，billd WebRTC LAN 经验值 100–200ms 且控制通道不可靠（unordered DataChannel、click 不带坐标、Ctrl 不 release——**严禁抄**）。
- **该补的是「语义层」与「能力面」**：观测/等待语义、输入租约、有界恢复、授权强制、文件/剪贴板/音频、结构化桌面、无人值守、多平台、可选信令/TURN。
- 纪律：**crossdesk GPL-3.0-only → 只借机制/协议/API 选型，净室重写，禁抄码禁链接**（其 server/web-client 为 LGPL-3.0，同样只借协议设计）；**billd MIT → 可直接抄代码，保留版权声明**（LICENSE.txt，作者 shuisheng）；FFmpeg 维持独立进程（LGPL）；usbmmidd 虚拟屏驱动为 Amyuni 捆绑，**再分发前须单独核实许可**。

## 1. 能力一：文件传输（价值高，M–L）

两家互补，合成一套协议，落在 rsp 现有 HTTP/WS 通道上：

- **编排抄 billd（MIT）**：md5 内容哈希秒传（`BD/src/utils/index.ts:228-246` getHash → spark-md5 换 node:crypto）；分片+片去重=天然断点续传（`S/src/controller/qiniuData.controller.ts:139-242` uploadChunk）；合并近乎原样抄（`:245-290` mergeChunk，fs-extra→原生 fs）。依赖全可去：七牛/MySQL 删、Redis→内存 Map。
- **传输协议借 crossdesk 思路（净室）**：64KiB 分片 + 1MiB 未确认滑动窗口 + ACK{file_id,acked_offset,flags} + **取消墓碑**（丢乱序晚到片）+ 每连接单发送槽串行队列 + 进度 1% 增量封顶 0.99（`CD/libs/controller/include/file_transfer_core.h`）。
- **必须修的 billd 原缺陷**：5KB 片太小（HTTP 开销大）→ 64KiB–1MiB；percentage===50 触发合并依赖响应顺序 → 改「全部片到齐」判定；**补合并后 md5 校验**（原代码没有）；并行加并发上限。
- rsp 落点：agent 新增 `/file/upload` `/file/download` `/file/progress`（HTTP 二进制+seq，WS 推进度）；workbench 新增 `rsp_files{list,transfer,status,cancel}` 工具；crossdesk 的 files 工具语义（offset 分页、单任务）可参考。crossdesk 无秒传无跨重连续传——rsp 用 billd 哈希秒传+片去重反而更强。

## 2. 能力二：界面远程观看（价值中–高，S–M）

- **查看器渲染升级（crossdesk 思路，S）**：receipt-ack（收到即回执，不等呈现）；背压 queue≥8 帧或>8MiB → 清空丢 delta 只等 IDR（requestKey 限频 1s）；present 只留最新帧 + rAF 合帧；**光标独立 overlay canvas + ease-out 动画**（输入命中仍用精确坐标）；WebCodecs prefer-hardware 失败自动降级 prefer-software。落点 `layers/l3-suites/rsp/workbench/ui/index.html`（机制见 `CD/apps/mcp/ui/video-player.ts:136-242,282-308`）。
- **画质档位协议（billd MIT 直抄，S）**：`BD/src/hooks/use-rtcParams.ts:6-165` 五组预设（码率 1–4000kbps/帧率 1–120fps/360–2160P/contentHint motion|text|detail）→ control.ws 增 `set_quality{bitrate,fps,height,hint}`，agent 映射 FFmpeg 码率热更+scale+fps（参考 `BD/src/utils/network/webRTC.ts:147-176` maxBitrate 热更、值不变跳过）。
- **多主控/屏幕墙地基（billd 思路，M）**：单采集 addTrack 多观看者扇出、每主控独立控制通道、断开互不影响（`BD/doc/流程.md`、remote/index.vue remoteDesk Map）——与已规划的 split 扇出 JPEG+h264 互补；群控=同一控制消息广播多设备（rsp 多主控编排天然适合）。
- **网络质量联动（billd MIT 思路，S）**：1s 统计 loss/rtt（`BD/webRTC.ts:76-119` getStats 模式）→ rsp 用 WS ack 计时估 rtt、帧序号缺口估 loss，进 `/stats`，超阈值自动降画质（rsp WAN 无拥塞控制/FEC 的短板用自适应降级补，不引入 WebRTC）。

## 3. 能力三：MCP 操控语义升级（价值最高，M 为主）

crossdesk 31 工具里最值得净室复刻的六组语义（全部在控制端本地实现，无远程往返）：

1. **观测/等待**（AI「操作→等生效」核心）：screenshot 返回 observation_id+source_rect；对解码帧区域算 FNV/xxhash 签名；`rsp_wait{changed|stable,region,stable_ms}` 每新帧比对（≠前次→changed；距上次变化≥stable_ms→stable）；分辨率/显示器变化 bump **geometry_epoch** 作废全部旧观测（STALE_OBSERVATION）；帧龄>2s 报 FRAME_TIMEOUT。参考 `CD/apps/cli/agent.cpp:474-497,538-565`、`libs/controller/src/frame_observation.cpp:5-27`。落点：workbench/lib/client.mjs 观测注册表 + 新工具。
2. **输入租约+批量可靠性**：按住键鼠 15s 租约到期自动 release；`rsp_release_inputs`；sequence **先全量预校验再发首事件**、逐步等远端 ack（2s 超时）、出错全量 release、operation_id 幂等缓存、回执三态 submitted/outcome_unknown/failed_before_submit + side_effect_possible（永不盲目重放）。参考 `CD/apps/cli/agent.cpp:300-344,411-412`。落点：现有 seq/ack 通道增量。
3. **有界恢复**：deadline 60s、≤3 次、退避 500/1500/4500ms、须预授权、恢复后重放画质设置、view-only 保持、AUTH_FAILED 等不可重试即停、old→new session 映射。参考 `CD/apps/mcp/src/sessions.ts:276-382`。落点：workbench 重连逻辑升级（现为无限退避）。
4. **授权强制**：view-only/control 分离；人工暂停/接管在**被控原生层**强制（模型无法绕过），暂停即 release 按住输入；凭据入 OS keyring（Win Credential Manager/mac Keychain/Linux secret-service），connection 与 unlock 凭据分离；**alias 冲突闸**防同别名静默改绑设备（防钓鱼）；devices 元数据原子写 0600。参考 `CD/apps/mcp/src/store.ts:90-180`、agent.cpp 四闸。
5. **结构化桌面（可选，M）**：C# 助手加 UIA（CUIAutomation8，STA，ConnectionTimeout 200ms 防挂死）；树裁剪 ≤128 节点+1200ms deadline+truncated 标志；密码元素脱敏拒动作；窗口枚举/激活；wait_ui absent 须 !truncated。参考 `CD/apps/desktop/src/platform/windows/desktop_automation.cpp:33-168`。
6. **锁屏/无人值守（L，见 §5 Windows 服务）**：unlock 步骤化、凭据绝不进 operation 缓存；SAS 经 sas.dll SendSAS+临时 SoftwareSASGeneration。

## 4. 延迟与稳定性对比结论

| 环节 | crossdesk | billd-desk | rsp 现状 | 动作 |
|---|---|---|---|---|
| 采集 | DXGI→WGC→GDI+3s 无帧看门狗+commit-after-start | Electron desktopCapturer 单屏 | FFmpeg ddagrab+静止去重 | **借看门狗+原子切换**（先起新采集再切流）M |
| 编码 | MiniRTC H264/AV1 固定序降级 | 浏览器 WebRTC | hwprobe 实测选路+缓存+拉黑 | **rsp 更优**，保持 |
| 网络 | ICE/SRTP/TURN | WebRTC GCC/FEC（WAN 抗丢包强） | 直连 WS（LAN 最快，WAN 队头阻塞） | 直连保持；WAN 用 loss/rtt 自适应降画质 S |
| 解码渲染 | 背压丢帧等 IDR+最新帧 rAF+光标 overlay | 浏览器 video | WebCodecs 硬解 | **借背压+光标** S |
| 控制 | 租约+逐步 ack+四闸 | unordered 通道（缺陷） | seq/ack+补 key-up（已避开 billd 缺陷） | **借租约/preflight** M |
| 重连 | 有界恢复状态机 | resume 全断重连+防熄屏 | 无限退避 | **借有界恢复** M；**抄 billd 防熄屏/resume** S |

可直接抄的 MIT 代码（留版权）：`BD/electron-main/index.ts:362` powerSaveBlocker→rsp 换 SetThreadExecutionState（C# 助手已在）；`:1242` powerMonitor resume→agent 重建采集/编码器；`BD/src/utils/index.ts:40-97` contentHint/applyConstraints 参数协议；use-rtcParams 档位表。

## 5. 多平台适配矩阵（能适配多少种）

**控制端：短期即 6 平台**——Win/mac/Linux 跑 Node workbench；Web/iOS/Android 走浏览器查看器（MJPEG 全兼容兜底 + WebCodecs H.264：iOS Safari 16.4+、Android Chrome 94+），零安装。

**被控端：短期 2 → 中期 4 → 远期 5**：

| 平台 | 状态 | 路线（采集+注入） | 借鉴 | 量 |
|---|---|---|---|---|
| Windows | ✅已实现 | ddagrab+硬编梯子+SendInput；无人值守=SYSTEM 服务+会话 helper+Winlogon 桌面 | crossdesk 服务架构思路净室（`CD/service_host.cpp:1253,1891`、sas.dll SAS、usbmmidd 虚拟屏） | 基线 S/无人值守 M |
| macOS | 🔨进行中 | 短期 ffmpeg avfoundation+videotoolbox 桥；中期 SCK(14+)+CGEvent | TCC 双授权（录屏+辅助功能，签名持久→无人值守可行，MDM 可预授）；libnut-darwin MIT 可抄 | 桥 S/原生 M |
| Linux | ⭕中期 | X11 XGetImage/XShm+XTest；headless Xvfb+Xfce；Wayland 走 portal ScreenCast/PipeWire+RemoteDesktop | libnut-linux MIT 可抄；crossdesk headless 方案思路 | X11 M/headless S/Wayland L |
| Android | ⭕中期 | MediaProjection+MediaCodec H.264+AccessibilityService dispatchGesture（免 root） | **两项目均无开源被控码**（billd Pro 闭源、flutter 仓库纯文档）→全新 Kotlin app 实现 RSP/1 | L |
| HarmonyOS | ⚠️远期 | 仅 PC/2in1：OH_AVScreenCapture+OH_Input | 权限 system_basic 需华为签名 ACL，普通应用拿不到 | L |
| iOS | ❌被控无解 | 全行业硬天花板：无公开注入 API，ReplayKit 仅采集且需手动启广播 | 只做控制端（浏览器查看器） | — |
| Web | 👁仅观看 | getDisplayMedia 推流可，无注入 API | billd web 仅观看先例 | 观看 M |

优先级：**P0 macOS 桥（进行中）→ P1 Linux X11/headless → P2 Android → P3 Windows 无人值守 → P4 Wayland → P5 鸿蒙 PC**；iOS 被控/Web 操控不做。
Top3 障碍：① iOS 无注入 API；② Android 无人值守（MediaProjection 每会话同意+前台服务+厂商杀后台）；③ 鸿蒙签名 ACL。

## 6. 连接方式与服务器自托管

现状：rsp 纯直连 IP:port+token（LAN 最低延迟、零依赖）——**这是差异化优势，保留**（crossdesk MCP 反而不支持 LAN 直连，只有 GUI 支持）。增量三层可选：

1. **可选出站注册/rendezvous（MIT 可抄，M–L）**：agent 主动 WS 连自建信令服务器注册设备码；**Redis TTL 10s + 心跳 5s 续期、过期判离线**（`S/src/config/websocket/handleMsg.ts:663-705`，billd 模式可直接借）；控制端经 rendezvous 查地址/协调打洞。设备码/密码鉴权参考 `S/src/controller/deskUser.controller.ts`（注意 billd 密码 MySQL 明文存储——rsp 必须哈希）。最小组件=Node WS 信令+Redis（或 SQLite/内存）+设备表；无需 MySQL/七牛/SRS（直播遗留）。
2. **可选 TURN 中继（crossdesk-server LGPL 思路，L）**：coturn 独立容器；**信令用 REST 共享密钥签发临时 TURN 凭据**（COTURN_AUTH_SECRET 不发客户端）+独立 nonce 密钥；端口参考 9099 信令/3478 STUN/50000–60000 UDP 中继。rsp 媒体仍走自有 WS 协议时，TURN 仅用于 TCP 不可达场景的 UDP 转发或改用 WebSocket-over-TURN，需净室设计。
3. **受信设备（思路，M）**：Ed25519 公钥配对+32B 挑战 10s 单次（`CD/docs/connection-architecture.md:232-242`），替代/增强 token，防设备伪装。

billd 私有化经验：客户端三 URL（wss/axios/coturn）可自定义（`BD/src/views/setting/urlModal.vue`+localStorage）→ rsp workbench/agent 配置同样支持自定义 rendezvous/TURN 地址。

## 7. 落地批次（建议）

- **S 批（快赢，各 ≤1–2 天）**：set_quality 档位协议+FFmpeg 热更；查看器背压/等 IDR/光标 overlay；/stats loss/rtt+自动降画质；防熄屏+resume 重建；采集无帧看门狗。
- **M 批（语义层）**：observation/wait+epoch；租约/release_inputs/sequence preflight；有界恢复；keyring+alias 闸；文件传输（billd 编排+crossdesk 窗口协议）；多主控扇出；rendezvous 注册；UIA 结构化桌面（可选）。
- **L 批（能力面）**：Windows SYSTEM 服务无人值守+SAS/unlock；Android app；TURN+临时凭据；Linux Wayland portal；虚拟屏/隐私屏（隐私屏注意 WDA_EXCLUDEFROMCAPTURE 思路：本地遮罩但采集穿透，`CD/privacy/privacy_capture_exclusion.h:14-16`）。
- 平台线并行：P0 macOS 桥收尾 → P1 Linux X11/headless。

## 8. 不要抄的清单（反面教材）

- billd 控制通道 `{ordered:false,maxRetransmits:3}`、click 不带坐标、组合键只 press 不 release（`BD/webRTC.ts:558`、`electron-main/index.ts:875/906`、`webrtc/index.vue:441,876`）。
- billd 密码明文存储、无合并后校验、50% 触发合并。
- crossdesk 任何源码本体（GPL）；MiniRTC 静态链接（LGPL copyleft 风险）。
- billd README 打勾但开源无码的功能（剪贴板/音频/屏幕墙/隐私屏/虚拟屏/自启/安卓被控）——别按 README 估工作量。

## 9. S 批实施与端到端验证记录（2026-11-23 晚，已完成）

S 批已全部落地并实测通过。改动均在源码，**生产生效需重启 DSH 宿主**（宿主进程内 agent 不热加载；新 RspInputHost.exe 12800B 已就位，旧 `lib/RspInputHost.old.exe` 被旧 helper 锁、重启后可删）。

- **S1 运行时画质**：新增 `rsp_quality` 工具（五档 preset + 6 knob + auto 开关）；协议 `cmd:'quality'`（agent `lib/protocol.mjs` + workbench mock 镜像）；`/info` 增 `quality`+`features.quality`，ack 回传生效快照。契约重生成 toolCount=11。
  **2026-11-26 清理**：preset、h264 三参、auto 开关已从工具面删除——`rsp_quality` 只留 AI 观察用的 JPEG 三参（jpegFps/jpegQuality/maxWidth），client 侧同样收窄。
- **S2 原子换档**：`capture.mjs _restartChannel`——新 FFmpeg 进程产出首帧才 handover，旧流持续供帧；新进程 5s 静默则 abort 保旧。**实测换档帧流不断（4s +285 NAL，最大间隙 116ms）**。
- **S3 防熄屏+唤醒重建**：input helper `SetThreadExecutionState`（awake/allow）；`capture.mjs _resumeTick` 检测 wall-clock 跳变重建采集 + `setScreen` 几何刷新。
- **S4 RTT+自动降档**：client ack RTT EMA(α.2)；`enableAutoQuality` 状态机（高 RTT 持续降档、健康升回、不超基线）；手动换档同步 auto 档位。
  **2026-11-26 清理**：自动降档整段删除（只服务人眼 h264，UI 从不调用）；RTT EMA 保留作 rsp_status 诊断。
- **S5 查看器背压**：`ui/index.html` 解码队列 >8 丢 delta 等 IDR（GOP 0.5s 内 resync）；SPS 变更自动重配置。保留零丢帧立即 drawImage，不 reintroduce rAF 合帧门。

**端到端自控实测**（控制端=本会话 rsp_*，被控端=本机 8797 生产 agent）：Win+R→启动记事本→中文/✓/破折号注入渲染正确→Ctrl+A 全选替换→鼠标移动，观察→操控→验证闭环全通；hd/smooth 两次换档零中断；20s 连续监测 ≈60fps、三通道 open、无断连、RTT≈5ms、被控端 drops 全 0。

**实测发现并修复的真 bug**：① `rsp_key` 的 modifiers 此前全程被忽略（助手只认物理键码）→ client `sendEvent` 展开为真实修饰键 down/up 序列；② 手动换档后 auto 档位不同步 → `_levelForBitrate` 同步。

**测试**：workbench 87/87、rsp-agent-win 22/22；隔离真实 FFmpeg 冒烟 `scripts/quality-smoke.mjs` ALL PASS（port 8766 + stub input，不碰生产）。