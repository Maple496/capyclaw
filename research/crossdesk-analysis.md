# crossdesk（mcp 分支）架构考古 → rsp 净室借鉴报告

**许可证红线**：crossdesk 客户端 GPL-3.0-only，配套 crossdesk-server / crossdesk-web-client 为 LGPL-3.0。rsp 纪律禁止复制/链接其代码。本报告只提取**思路/机制/API 选型/协议设计**，供 rsp 净室重写；所有「sketch」均为独立设计，不抄实现。路径均相对 `crossdesk-mcp/`。MiniRTC 为空 submodule（`deps/submodules/minirtc`，github kunkundi/minirtc），其内部 ICE/编码/SRTP 只能从调用面+docs 推断，无行号。

## 0. 架构总览
C++ xmake 原生核心（采集/编码/输入/服务）+ slint UI + `apps/mcp` TS MCP 服务。**TS 不 FFI**：spawn `crossdesk-cli agent --stdio --password-fd 3 --video-ws`（`apps/mcp/src/native.ts:114-135`），JSON-lines RPC `{id,method}→{id,ok,result|error{code,retryable,side_effect_possible}}`（`native.ts:192-270`）。密码走 fd3 写后 zero-fill。视频经 CLI 内置 loopback WS（`apps/cli/video_server.cpp`）给浏览器 WebCodecs 解。副作用方法超时/abort 只发 best-effort cancel、**永不重放**（`native.ts:201-209`）。

## 1. Top 8 借鉴总表
| # | 机制 | rsp 落点 | 价值 | 量 |
|---|---|---|---|---|
| 1 | 观测语义 observation_id+区域帧哈希+wait changed/stable | 控制端对解码帧算区域哈希，新增 wait 工具 | 高 | M |
| 2 | 输入 15s 租约+sequence 预校验+逐步回执+四闸人工暂停 | 现有 seq/ack 通道加租约定时器/release_inputs/preflight | 高 | M |
| 3 | 断线有界恢复状态机（60s/3 次/退避/预授权/重放设置） | workbench 重连升级为有界 recovery+view-only 保持 | 高 | M |
| 4 | 文件传输 64KiB 分片+1MiB 未确认窗口+ACK/取消墓碑 | HTTP/WS 净室复刻分片协议 | 高 | L |
| 5 | 采集后端 DXGI→WGC→GDI 有序降级+3s 无帧看门狗+commit-after-start | FFmpeg 采集加无帧看门狗与后端切换原子提交 | 高 | M |
| 6 | 安全桌面：SYSTEM 服务+Winlogon 桌面 DXGI 采集/SendInput+SAS | C# 助手扩为服务+会话助手，解锁/SAS | 高 | L |
| 7 | 观看渲染：receipt-ack+背压丢帧等 IDR+最新帧 rAF+光标独立 overlay | WebCodecs 查看器加背压/光标动画 | 中 | S |
| 8 | 凭据 keyring+alias 防钓鱼闸+Ed25519 设备身份 | workbench 凭据保险库+设备公钥配对 | 中 | M |

## 2. 观测语义（AI「操作→等生效」核心）
全在**原生 CLI C++ 层**（控制端本地，对解码后 NV12 算，无远程往返）。`Observation{id,generation,epoch,region,signature}`（`apps/cli/agent.cpp:66-73`）。screenshot 异步 PNG worker，metadata 含 `frame_id/display_index/source_rect/frame_age_ms`（`agent.cpp:538-551`）；`observation_id="obs_<gen>_<seq>"`，deque≤32（`:561-565`）。**FrameSignature**=FNV-1a 64bit 逐字节哈希 NV12 区域亮度行+对齐偶数 chroma（`libs/controller/src/frame_observation.cpp:5-27`）。wait 在 Tick 每新帧算区域签名：≠前次→changed；距上次变化≥stable_ms→stable（`agent.cpp:474-497`）。**geometry_epoch**：分辨率/显示器/generation 变化即 ++epoch 并清空全部 observations（`:424-440`）→动作/等待报 STALE_OBSERVATION。帧龄>2000ms→FRAME_TIMEOUT（`:534`）。stable_ms 100–5000 默认 500（`:998`）；action 内嵌 wait 默认 stable 200/timeout 1000（`apps/mcp/src/common.ts:137-139`）。
**rsp sketch**：控制端对 H.264 解码 NV12（或 JPEG 解码 raw）区域算 xxhash/FNV，注册 observation_id+epoch；新增 `wait{changed|stable,region,stable_ms}` 工具；分辨率/显示器变化 bump epoch 作废旧观测。价值高/量 M。

## 3. 输入可靠性 + 授权/凭据
**租约**：`input_lease_=now+15s` whenever 有按住输入（`agent.cpp:320`）；Tick 到期自动 ReleaseInput（`:411-412`）；回执带 input_lease_ms。**sequence**：全部步骤先验证再发首事件（`:309`）；每步推进必须等远端输入回执（REMOTE_ACK_TIMEOUT 2000ms `:300-304`）；总时限 25s（`:447`）；出错全量 ReleaseInput。回执 `submitted/outcome_unknown/failed_before_submit`+side_effect_possible+retryable:false（`:321-331`）。operation_id 幂等缓存（`:340-344`）。**人工暂停强制点**：paused_/human_control_/allowed_/ControlEnabled 四闸在每个动作步与写操作（`agent.cpp:235,442-446`），control_owner=human/agent/none，pause/take_over→ReleaseInput（`:1066-1072`）；被控侧另有 ControlEnabled 双端强制。键态对账 seq 单调+desired pressed 集合 reconcile（`apps/desktop/src/gui/features/input/keyboard_controller.cpp:344-359`）。
**凭据**：`apps/mcp/src/store.ts` 用 @napi-rs/keyring（Win Credential Manager/mac Keychain/Linux secret-service），account=sha256([dir,server,port,device_id,purpose])，connection 与 unlock 凭据分离（`:90-96`）；devices.json 只存元数据不存密文；原子写 tmp+rename 0600（`:171-180`）；**alias 冲突闸**防同 alias 静默改绑 device_id/server/port（防钓鱼 `:132-138`）。
**有界恢复**：`apps/mcp/src/sessions.ts:276-382` monitor 1s 探活；recover deadline=now+60000、attempts≤3、退避 min(500*3^(n-1),5000)=500/1500/4500ms；human_paused 禁止恢复；重读 store 校验 alias→connectSaved→恢复 desiredControl（view-only 保持 control:false `:327`）→重放 video_settings+audio→replacements 映射 old→new≤128。不可重试错误 AUTH_FAILED/DEVICE_ALIAS_CONFLICT/tls_certificate_error→break。setRecovery 须已存预授权（`:365`）。
**rsp sketch**：seq/ack 通道加租约定时器+release_inputs+sequence preflight+逐步 ack；workbench 重连升级为有界 recovery（deadline/attempts/退避/预授权/重放画质设置/view-only 保持）；凭据入 OS keyring+alias 防钓鱼闸。价值高/量 M。

## 4. 原生采集编码管线
**后端有序降级**：`capture_backend_policy.h:16-20` WindowsCaptureBackendOrder={Dxgi,Wgc,Gdi}。`screen_capturer_win.cpp:58` kCaptureStallTimeoutMs=3000；CheckCaptureProgress 无帧→先 DXGI RequestTopologyRefresh，再 advance 到下一后端（`:1280-1303`）；WGC 静态帧豁免（`:1282-1283`）。**commit-after-start**：TryStartBackend 候选 Start 成功后才提交 impl_ 并置 committed 标志发布帧，失败候选释放资源不替换当前后端（`:700-758`）；StartPreferredBackend(after) 从失败后端之后续序（`:761-768`）。
**安全桌面采集**：SYSTEM 助手绑 Winlogon 输入桌面后跑 DXGI Desktop Duplication 可采锁屏（`secure_desktop_dxgi_capture.h:27-156`）；WAIT_TIMEOUT 用缓存像素保持节奏。
**平台**：macOS=ScreenCaptureKit（`screen_capturer_sck_impl.mm`）；Linux=X11+Wayland pipewire/portal+DRM。**编码**：H264/AV1（`config_center.h:30`，无 HEVC），运行时切换 MiniRtcUpdateConnectionSettings(peer,hardware,av1,turn)（`peer_transport.cpp:92-97`）；编码在 MiniRTC submodule 内。
**虚拟显示器**：Amyuni usbmmidd_v2 IDD 驱动随包，≤4 屏，plug/unplug 经 session helper IPC 异步+status 轮询（`virtual_display/usbmmidd_policy.h`）；Linux 无头 --headless-size 建虚拟屏。
**隐私屏**：SetWindowDisplayAffinity=WDA_EXCLUDEFROMCAPTURE(0x11)——本地显示不透明遮罩但采集收到其后桌面（WDA_MONITOR 会黑屏故不用）（`privacy/privacy_capture_exclusion.h:14-16`）；高 band=18 遮罩窗经 RuntimeBroker 注入；低层键鼠 hook 拦截本地输入+交接释放按住键；CheckCoverage 持续校验 band/几何/affinity/重叠，丢失即关隐私 fail-safe（`privacy_backend_win.cpp:313-387`）。
**rsp sketch**：FFmpeg 采集加无帧看门狗（3s）+后端切换原子提交（先起新采集再切流）；虚拟屏/隐私屏按需。价值高/量 M（看门狗）/L（虚拟屏/隐私屏）。

## 5. 输入注入 + 安全桌面服务
**用户态**：InjectOnUserDesktop 先 IsCurrentSessionUnlocked→绑桌面→仅 desktop.name()=="Default" 才 SendInput（`windows_input_injector.cpp:22-46`）；专用 UserDesktopInputWorker 线程避免 SetThreadDesktop ERROR_BUSY（`:48-92`）。OpenInputDesktop 需 DESKTOP_JOURNALPLAYBACK 否则即便 SYSTEM 也 ACCESS_DENIED（`interactive_desktop.h:117-180`）；WTS 解锁探测 SessionState==Active 且 SessionFlags==UNLOCK（`:71-92`）。
**服务架构**：CrossDeskService（Session0 SYSTEM，管道 `\\.\pipe\CrossDeskService`）LaunchUnattendedHost（CreateProcessAsUserW 拉用户会话宿主）/LaunchSessionHelper（监控锁屏）/LaunchSecureInputHelper（SYSTEM 绑 Winlogon 做安全桌面注入）（`service_host.h:21-24`；`service_host.cpp:1253,1891`）。
**SAS/解锁**：SendSasNow LoadLibrary sas.dll→GetProcAddress SendSAS→临时置 SoftwareSASGeneration=1 再还原（`service_host.cpp:808-849`）；unlock 用 BuildUnlockSteps，凭据绝不进 operation 缓存（`agent.cpp:748-792`）。
**桌面切换分发**：DispatchDesktopInput 仅 not_injected（明确注入前拒绝）才换服务路径重试，管道超时可能已生效→绝不重放（`desktop_transition_policy.h:48-76`）。
**鼠标坐标**：归一化 [0,1]→clamp*(display.width-1)+display.left（含负原点）→虚拟桌面像素*65535+MOUSEEVENTF_ABSOLUTE|VIRTUALDESK；DPI 感知作用域（`mouse_controller.cpp:65-90,131-146`）。
**rsp sketch**：C# SendInput 助手扩为 Windows 服务+用户会话助手+安全桌面助手三进程；Default 桌面检测+JOURNALPLAYBACK 权限；SAS 经 sas.dll；解锁步骤化+凭据不缓存。价值高/量 L。

## 6. 结构化桌面（UIA）
`apps/desktop/src/platform/windows/desktop_automation.cpp:33-49` thread_local STA，CUIAutomation8 回退 CUIAutomation，put_ConnectionTimeout/TransactionTimeout(200) 防无响应应用挂死。Tree=ControlViewWalker BFS，上限 limit 节点+1200ms deadline+depth，truncated 标志；IsPassword→secure 抹 name/value 且动作拒 SECURE_ELEMENT（`:81-128`）。press=Invoke→SelectionItem.Select→Toggle 回退链；set_value=ValuePattern.SetValue（`:50-80`）。DesktopWindows=EnumWindows 可见+无 owner≤128，activate=ShowWindowAsync(SW_RESTORE)+SetForegroundWindow（`:139-168`）。waitUI absent 须 !truncated（截断树不能证明不存在）（`sessions.ts:886-899`）。
**rsp sketch**：C# 助手加 UIA 树裁剪（≤128 节点+deadline+truncated）+窗口枚举/激活+元素 press/set_value；密码元素脱敏。价值中/量 M。

## 7. 文件 / 剪贴板 / 音频
**文件**：`libs/controller/include/file_transfer_core.h` kFileChunkSize=64KiB（`stream_names.h:26`）；每 pump 至多 1 chunk、未确认窗口 sent-acked<1MiB（`:105,:127`）；ACK{file_id,acked_offset,total_size,flags}（bit0 complete/bit1 cancel）；**取消墓碑** cancelled_incoming_ 丢 KCP 乱序晚到 chunk 不重建 staging（`:271-286`）；AddRange 区间跟踪乱序写+seekp(offset)（`:323`）；进度 1% 增量完成前封顶 0.99（`:439-442`）；**每连接单发送槽** outgoing_（Start 已有则 false `:89`）→单任务串行，接收按 file_id 多文件并发。**无哈希秒传、无跨重连断点续传**。走 KCP 可靠流 file/file_feedback。MCP files=list/list_result 轮询 offset 分页+25s deadline（`sessions.ts:842-869`）。
**剪贴板**：CF_UNICODETEXT get/set；CF_HDROP≤128；SetFiles 强制 DROPEFFECT_COPY；监控=AddClipboardFormatListener WM_CLIPBOARDUPDATE；ChangeCount=GetClipboardSequenceNumber（`clipboard.cpp`）；128KiB 上限。
**音频**：WASAPI loopback miniaudio s16/单声道/48000Hz（`speaker_capturer_wasapi.cpp:30-45`）；MCP 累积 PCM→手工拼 RIFF/WAVE 头→base64 audio/wav（`agent.cpp:353-382`）。
**rsp sketch**：HTTP/WS 净室复刻分片协议（64KiB chunk+滑动窗口 ACK+取消墓碑+单任务队列+进度），断点续传可自研增强；剪贴板 C# 助手 CF_UNICODETEXT+序列号监控；音频 WASAPI loopback→WAV。价值高（文件）/中（剪贴板/音频）/量 L/M/S。

## 8. 观看渲染 + 延迟对比
**WebCodecs 查看器** `apps/mcp/ui/video-player.ts`：帧二进制头 magic(CDV1/CDN1/CDA1)+generation+sequence+timestamp+key；**收到即回 ack（receipt, not presentation）**直发原生 CLI 约束写入即便解码/canvas 慢（`:136-138`）；背压 queue≥8 帧或>8MiB→清空+waitingKey+requestKey（`:139-144`），decodeQueueSize≥4→waitingKey，generation 变/sequence 不连续→waitingKey 丢 delta 只等 key（`:188-193`），requestKey 限频 1s。SPS/PPS→avc1 codec，signature 变化才重配 decoder（`:198`）；optimizeForLatency:true+prefer-hardware，失败自动降级 prefer-software（`:199-224`）。present 只留最新帧+rAF 合帧 draw（`:238-242`）；NV12 raw 路径 transfer ArrayBuffer 零拷贝（`:181-185`）。**光标独立 JSON 消息→overlay canvas 独立 rAF ease-out 动画**，仅呈现层、输入命中用精确坐标（`:282-308`）。
**原生 loopback WS** `video_server.cpp`：ticket≤32/TTL15s/一次性消费即 erase/绑 view+session+generation（`:480,:495,:225`）；精确 Host+双 Origin 白名单；ack 按序匹配 receipts.front 才减 outstanding（`:245-253`）；背压跳帧+合帧光标。协议文档 `apps/cli/docs/automation-protocol.md:84` access unit≤4MiB、溢出丢 dependent 帧直到 IDR。
**延迟对比**（crossdesk vs rsp）：
| 环节 | crossdesk | rsp | 借鉴 |
|---|---|---|---|
| 采集 | DXGI/WGC/GDI+3s 看门狗 | FFmpeg ddagrab 静止去重 | 无帧看门狗 |
| 编码 | MiniRTC H264/AV1 硬编 | hwprobe nvenc→d3d12va→…实测选路 | rsp 更优 |
| 网络 | ICE/SRTP/TURN（P2P 或中继） | HTTP+WS 直连 | 直连更低延迟 |
| 解码 | WebCodecs prefer-hw→sw 降级 | WebCodecs 硬解 | 自动降级 |
| 渲染 | 最新帧 rAF+背压丢帧等 IDR+光标 overlay | JPEG/H264 帧通道 | 背压+光标动画 |
| 输入 | SendInput+租约+逐步 ack | SendInput~0.5ms+seq/ack | 租约+preflight |
rsp 玻璃到玻璃 p50≈30ms、闭环 click→可见 72–88ms 已优；crossdesk 额外 ICE/SRTP 开销。**rsp 落点**：查看器加背压丢帧等 IDR+receipt-ack+光标独立 overlay。价值中/量 S。

## 9. 连接方式与服务器自托管
**连接模式全景**：
| 模式 | 机制 | 源码 |
|---|---|---|
| 设备 ID+信令（默认） | WSS 信令 api.crossdesk.cn:9099；MiniRtcJoinConnection("ID@密码")；被控 offer/控制 answer；ICE 选 P2P 或 TURN；视频/音频/数据 SRTP(DTLS) | docs/connection-architecture.md:79-83 |
| 局域网直连（**GUI-only**） | TCP52888 仅认证入口，媒体 ICE UDP；TLS1.3 WSS /crossdesk/lan/v2；6 位密码 Argon2id m=19456 t=2 p=1；HostOnly ICE 禁 STUN/TURN；限流 20/5 失败 900s | docs/connection-architecture.md:109-224；lan_transport.cpp |
| 受信设备 | Ed25519 公钥配对，32B 挑战 10s 单次；离线复制公钥配对；identity.json 0600 | docs/connection-architecture.md:232-242 |
**MCP 不支持 LAN**：agent 仅 --server/--port（`native.ts:114-135`），main.cpp:1059 明示 No IP direct connection；LAN 52888 是 GUI 功能。TURN 模式 off/auto/udp/tcp（`config_center.h:128`），LAN 禁 TURN（`lan_runtime.cpp:48`）。
**自托管 crossdesk-server**（LGPL-3.0，C++17+Xmake，README via raw.githubusercontent.com/kunkundi/crossdesk-server/cli）：WSS 信令+设备身份/密码验证+在线状态+会话协调+**临时 TURN 凭据**；**SQLite** 持久化设备/在线/会话；Web 管理后台 /admin；Coturn 独立容器。端口 9099 TCP（信令+HTTPS stats+admin）、3478 TCP/UDP（STUN/TURN）、50000–60000 UDP（TURN 中继）；Compose 默认 9099、独立二进制 9090；信令连接上限 8192。Docker Compose host 网络，COTURN_AUTH_SECRET 信令与 Coturn 共享密钥（不发客户端→信令用 REST 共享密钥签发临时 TURN 凭据）+COTURN_STATELESS_NONCE_SECRET 独立 nonce 密钥（docs/SELF_HOSTING.md）。自签证书仅覆盖 EXTERNAL_IP，两端须信任根证书。
**crossdesk-web-client**（LGPL-3.0，原生 HTML/CSS/JS 无构建）：WebRTC 视频+音频，window.CROSSDESK_CONFIG 自定义 WSS；服务端下发完整 ICE 列表+临时 TURN 凭据，TURN 共享密钥仅留服务器；文件双栏拖拽/文件夹、剪贴板双向文本、分辨率记忆、信令心跳自动重连。
**billd-desk-server 对照**（MIT，galaxy-s10，Node/Koa2/Socket.io/Sequelize/MySQL/Redis）：注册=ws join 带 desk_user_id→Redis 记录 desk_user_uuid **TTL 10s**，心跳 5s 刷新 TTL，过期订阅判断开（billd-desk/doc/思路.md）；Coturn+SRS+FFmpeg 中继。**可直接借**（MIT）：Socket.io 房间+Redis TTL 注册+心跳过期判离线这套 rendezvous 模式。
**rsp 增量 sketch**：保留纯直连 IP:port+token（LAN 最低延迟）；**可选出站注册**——agent 主动 WS 连自建 rendezvous，Redis TTL 10s+心跳 5s（billd 模式，MIT 可净室参考），控制端经 rendezvous 查设备地址/打洞；**可选 TURN**——coturn+信令 REST 共享密钥签发临时凭据（crossdesk-server 思路，LGPL 只借协议设计）。最小组件=信令 WS+Redis 注册表+coturn+临时凭据签发。价值中/量 L。

## 10. DSH 集成差异点
`apps/mcp/integrations/deepseek-harness/`：host.js 监听 tools/result 仅限 mcp__crossdesk__{open,connect,open_browser,unlock}，校验 structuredContent{browser_launch_url 正则 http://127.0.0.1:port/launch/<32-128>,origin 一致,expires≤60s}；桥路由 /api/crossdesk.sidebar 走 ctx.connection.fetch（宿主认证+origin 围栏）；poll 带 client_id **所有权租约 5s**+ack/release。client.js 仅 dshDesktop protocolVersion=1 隔离 webview（Web iframe 不能嵌受保护页，绝不放宽 framing 策略）；750ms 轮询；绝不记录 launcher URL。模型被指示不读配对凭据（server.ts:88）。
**rsp 差异**（已有 portal-hud）：可借一次性 ticket launch URL+所有权租约 polling+严格 structuredContent 校验。价值中/量 S。

## 11. rsp 现有设计反而更优
1. **hwprobe 主动功能实测+缓存+运行时拉黑降级**（nvenc→d3d12va→vulkan→mf-hw→libx264）比 crossdesk 固定 DXGI→WGC→GDI 序+3s 无帧**反应式**降级更细粒度、更早避坑；crossdesk 的 commit-after-start 原子提交值得补入。
2. **纯直连 HTTP/WS+JPEG/H264 双通道、零依赖 Node agent**，无 ICE/SRTP/信令开销，LAN 玻璃到玻璃 p50≈30ms；架构远比 crossdesk C++ 服务+MiniRTC submodule 轻。crossdesk 的租约/有界恢复/观测语义是 rsp 该补的「语义层」，而非传输层。

**净室纪律**：以上均为机制/协议/API 选型层面借鉴；rsp 落地须独立编写，不复制 crossdesk 源码、不链接其库；GPL 客户端与 LGPL 服务端的实现细节一律重写。