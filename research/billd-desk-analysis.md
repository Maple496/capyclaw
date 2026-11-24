# billd-desk 开源版代码考古报告（对照 rsp 的借鉴分析）

分析对象：`research/billd-desk/billd-desk-main`（客户端，MIT）与 `research/billd-desk-server/billd-desk-server-main`（信令服务端，MIT，已补下载）。路径约定：客户端路径相对 billd-desk-main；服务端路径加前缀 `S/`，相对 billd-desk-server-main。只读分析，全部结论以代码为准，README 打勾不作数。

## 1. 架构与仓库边界

- 客户端 Vue3+Electron 33。被控端首页 `src/views/remote/index.vue`（设备码/密码+采集），主控端 `src/views/webrtc/index.vue`（观看+键鼠采集）。`electron-main/index.ts` 是唯一原生层：nut-js 输入、desktopCapturer、窗口管理。
- 采集管线：`desktopCapturer.getSources({types:['screen']})`（electron-main/index.ts:1092，循环里只 push 第一个源）→ `getUserMedia` 旧式 `chromeMediaSource:'desktop'`（src/views/remote/index.vue:704，**audio:false**）→ 浏览器原生 WebRTC 编码。全仓库 grep 无 WebCodecs/Web Worker/Web Audio/硬编开关/H265/AV1 代码——README 技术栈的这些词是直播遗留或 Pro 宣传。
- 信令：Socket.io 房间模型，**roomId=deskUserUuid（设备码即房间号）**。服务端 `S/src/config/websocket/index.ts:190-373` 注册 billdDeskJoin/StartRemote/UpdateUser/Behavior；`S/src/config/websocket/handleMsg.ts:663-836` 处理入房（Redis TTL 10s）与发起远控（双端密码校验+在线查询）；offer/answer/candidate 纯房间转发（S/src/config/websocket/index.ts:420-463）。控制消息实际走 WebRTC DataChannel，ws 只是备用 relay。
- 输入库：`@nut-tree-fork/nut-js` 4.2.2（electron-main/index.ts:22 require）→ libnut → Win32 SendInput，**用户态，无驱动级**（无 robotjs/Interception）。
- 服务端 Koa2+Sequelize/MySQL+Redis+socket.io 4.7+redis-adapter+qiniu；含大量 billd-live 直播遗留（srs/meeting/PK/wallet/弹幕），与远控无关。ws maxHttpBufferSize=100MB（S/src/config/websocket/index.ts:162）。

## 2. README 功能核实表（以代码为准）

| 功能 | README | 代码真相 | 证据 |
|---|---|---|---|
| 文件传输 | ✓ | 未实现。仅原语：`dataChannelSendBlob`（src/utils/network/webRTC.ts:522）与 `use-upload.ts` 分片上传均**无调用点**；服务端 qiniuData 是素材云存储 | grep 全 src 无 useUpload/blob 调用 |
| 剪贴板同步 | ✓ | 无。navigator.clipboard 仅复制设备码（src/views/remote/index.vue:769、inviteInfo.vue:37），无剪贴板 IPC | |
| 远程音频 | ✓ | 无。audio:false（remote/index.vue:704），仅 audioContentHint 占位 | |
| 多屏操作 | ✓ | 只采第一个屏幕源；坐标/缩放只按 primaryDisplay | electron-main/index.ts:1092、1139 |
| 屏幕墙/批量群控 | 清单✓ | 无。主控单 receiverId 单 video；服务端 grep 无群控 | 对比表亦承认不支持 |
| 隐私屏/虚拟屏/扩展屏 | ✓ | 零代码，Pro 功能（parsec-vdd 等） | |
| 开机自启 | ✓ | 无 setLoginItemSettings/托盘 | |
| 锁屏保活 | ✓ | 实为 `powerSaveBlocker.start('prevent-display-sleep')`（electron-main/index.ts:362），防熄屏不防锁屏；doc/思路.md:11-16 自认锁屏时 ws/webrtc 会断 | |
| 连接鉴权/自定义设备码 | ✓ | 真实：uuid+password（8 位随机）MySQL **明文**存储比对（S/src/service/deskUser.service.ts:85-96）；只能改密码，uuid 不可改（updateByUuid 过滤 uuid） | S/src/controller/deskUser.controller.ts:65-107 |
| 设备分组 | ✓ | 仅「最近连接」localStorage 列表（src/views/deviceManage/index.vue），无分组 | |
| 组合键 | ✓ | 仅 Ctrl/Meta+字母，且只 press 不 release（见缺陷 2） | src/views/webrtc/index.vue:425-485 |
| 多主控 | ✓ | 真实：同房间多主控各建 RTCPeerConnection，被控按 sender 维护 remoteDesk Map，断开一个不影响其他 | doc/流程.md、remote/index.vue |
| 硬编/H265/AV1/驱动级键鼠/鼠标模式 | Pro README | 开源零代码 | |

## 3. 两个「几乎不可修复」已知缺陷（代码推断）

1. **权限**：输入与采集全绑在 Electron 用户会话进程。nut-js=用户态 SendInput → UIPI 挡住对管理员/UAC 窗口的注入，够不到 Winlogon 锁屏/安全桌面，发不了 SAS；macOS 需 TCC 辅助功能+录屏授权；doc/思路.md 明确锁屏即断线。Electron 渲染进程沙箱+用户态注入的架构无法跨越会话/桌面边界，故「几乎不可修复」。**rsp 避法**：agent 已是独立 Node 进程+FFmpeg ddagrab+SendInput C# 助手，不在 Electron 沙箱里，天然绕开采集权限问题；再进一步做 SYSTEM 服务/会话跨越即可，勿把被控端塞进 Electron。
2. **控制**：控制通道 `createDataChannel('MessageChannel',{maxRetransmits:3,ordered:false})`（src/utils/network/webRTC.ts:558）——不可靠+乱序承载键鼠：a) leftClick/rightClick 注入时忽略坐标、只点当前光标（electron-main/index.ts:875/906），依赖先到的 mouseMove，乱序下 click 可先于 move 执行→点错位置；b) handleKeyCombination 只发 keyboardPressKey([Ctrl,字母]) 从不 release（webrtc/index.vue:441-447），且 handleKeyDown/Up 遇 ctrlKey||metaKey 直接 return（:876、:903）→ Ctrl+C 后 Ctrl 与 C 双双卡死；c) mouseMove 无节流、全链路无 ack。**rsp 已有 seq/ack+有序 WS+断开补 key-up，天然避开；借鉴本项目时严禁抄这个通道设计。**

## 4. Top 8 可借鉴项

| # | 功能 | 实现位置 | 机制一句话 | 关键依赖 | rsp 落点与改造量 | 价值 |
|---|---|---|---|---|---|---|
| 1 | NAT 穿透信令+TURN | S/src/config/websocket/handleMsg.ts:707-836；src/utils/network/webRTC.ts:539-567；src/hooks/use-websocket.ts:343-530 | Socket.io 房间转发 offer/answer/candidate+coturn（默认 turn:hk.hsslive.cn，凭据 hss/123456 硬编码可自定义） | socket.io、coturn | workbench 加可选 rendezvous 模式，agent 出站 ws 注册；**L**（借思路为主，MIT 代码可抄） | 高 |
| 2 | 设备码/密码鉴权+在线注册 | S/src/controller/deskUser.controller.ts:13-107；S/src/config/websocket/handleMsg.ts:663-705、166-199、314-342 | uuid=房间号；Redis deskUserUuid→socket_id TTL10s，客户端 2s 心跳续期，断开清理；离线靠 TTL 自然过期 | MySQL+Redis（可简化 SQLite/内存） | rsp 设备码/无人值守发现/自定义密码；**M**（思路+部分代码） | 高 |
| 3 | 运行时画质调节 | src/utils/network/webRTC.ts:147-176；src/utils/index.ts:40-97；src/hooks/use-rtcParams.ts | `encodings[0].maxBitrate` 热更+track.applyConstraints(帧率/分辨率)+contentHint(motion/text/detail)；预设 1-4000kbps/1-120fps/360-2160P | 无 | rsp 控制通道加 set_quality，FFmpeg 侧热更码率/帧率/缩放；**S**（思路移植，参数协议可抄） | 高 |
| 4 | 文件传输基建 | src/hooks/use-upload.ts；src/utils/index.ts:228-273；S/src/controller/qiniuData.controller.ts:139、245；webRTC.ts:522 | spark-md5 全文件哈希秒传+5KB 分片(≤100 片)+Redis 进度+合并；DataChannel 裸 blob 原语备用；P2P 收发流程需自建 | spark-md5 | rsp 文件传输：抄分片/秒传/进度协议，传输改走现有 HTTP/WS；**M**（MIT 代码可抄，去七牛/MySQL 依赖） | 高 |
| 5 | 多主控房间模型 | doc/流程.md；src/views/remote/index.vue（remoteDesk Map）；S/src/config/websocket/handleMsg.ts:141-164 | 一路流 addTrack 给多个 PC，每主控独立 DataChannel；batchSendOffer 返回房间 socket_list | 无 | rsp 屏幕墙/群控地基：单采集多观看者扇出（与已规划 split 扇出互补）；**M**（借思路） | 中高 |
| 6 | 无人值守保活+睡眠恢复 | electron-main/index.ts:355-373、1242-1275；src/views/remote/index.vue:564 | powerSaveBlocker 防熄屏；powerMonitor suspend/resume→渲染进程，resume 时全断开重连 | Electron API | agent 用 SetThreadExecutionState（C# 助手已在）；resume 触发采集/编码器重建；**S**（借思路+少量代码） | 中 |
| 7 | 网络质量监测 | src/utils/network/webRTC.ts:76-145 | 1s getStats 算 loss=packetsLost/packetsReceived、rtt=currentRoundTripTime，UI 展示 | WebRTC getStats | rsp /stats 增丢包/rtt 估计（WS ack 计时）+自动降画质联动；**S**（借思路） | 中 |
| 8 | 归一化坐标+DPI | src/hooks/use-ipcRendererSend.ts:200-243；src/views/webrtc/index.vue:966-1046；electron-main/index.ts:1139 | 0-1000 千分比坐标×primaryDisplay×scaleFactor，分辨率无关 | 无 | rsp 多显示器/DPI 场景协议参考（单屏已有 frame 换算）；**S**（借思路） | 中 |

次要可借鉴：NUT_KEY_MAP DOM code→键位映射表（src/constant.ts:66-152，MIT 可直接抄，供 workbench 浏览器侧按键采集）；私有化三 URL 自定义 wss/axios/coturn（src/views/setting/urlModal.vue+localStorage）；单实例锁（electron-main/index.ts:49）与版本检查（src/api/deskVersion.ts）。凡直接抄代码须保留 MIT 版权声明（LICENSE.txt，作者 shuisheng）；nut-js 依赖本身 Apache-2.0，不在抄袭范围；FFmpeg 仅服务端录屏转码出现（webmToMp4），rsp 维持独立进程调用。

## 5. 仓库边界与补下载

- **billd-desk-server**：已下载并纳入分析（信令/鉴权/设备码/分片上传全在此）。
- **billd-desk-admin**（后台管理）：设备分组若实现应在此，开源客户端无分组代码；研究设备管理可补下载。
- **billd-desk-flutter**（移动端）：安卓被控唯一可能的开源落点，研究安卓被控需补下载。
- Pro 闭源：硬编/驱动级键鼠/隐私屏/虚拟屏/屏幕墙/群控均无代码可借。
