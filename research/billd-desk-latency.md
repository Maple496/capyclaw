# billd-desk 聚焦增补：文件传输可抄代码 / 延迟稳定性对比 / 画质协议

路径约定同主报告：客户端相对 billd-desk-main，`S/`=billd-desk-server-main。MIT 可抄，保留版权（LICENSE.txt，作者 shuisheng）。

## 1. 文件传输：可直接移植的协议与代码

总流程（src/hooks/use-upload.ts:9-91）：getHash 全文件 md5 → fetchUploadProgress 若 code===3 **秒传**直接 fetchUpload → splitFile 切片 → **并行** fetchUploadChunk（FormData：prefix/hash/ext/chunkName/chunkTotal/uploadFiles）→ 某片响应 percentage===50 时触发 mergeAndUpload（merge+upload，isMerge 防重）→ 1s 轮询进度至 100。

| 环节 | 精确位置 | 机制 | rsp 移植（Node HTTP/WS） |
|---|---|---|---|
| 秒传 | src/utils/index.ts:228-246 getHash（sparkMD5.ArrayBuffer）；S/src/controller/qiniuData.controller.ts:405-445 getProgress（existsSync 成品→code3） | 内容哈希寻址，文件名无关 | spark-md5→node:crypto md5（零依赖）；存在性查 agent 本地目录 |
| 分片 | src/utils/index.ts:249-273 splitFile | max=50*100=**5KB**；>100 片则 max=ceil(size/100)，chunkName=序号 | 片改 64KB–1MB（5KB HTTP 开销过大）；保留≤100 片上限 |
| 传片 | S/src/controller/qiniuData.controller.ts:139-242 uploadChunk | 存 UPLOAD_DIR/hash/序号；existsSync 去重（code2，天然断点续传）；percentage=(已传/总数*100)/2；写 Redis fileProgress TTL24h（:121-136） | agent HTTP POST 二进制+seq；Redis→内存 Map；保留片去重 |
| 合并 | S/src/controller/qiniuData.controller.ts:245-290 mergeChunk | readdirSync 按序号数值排序→Buffer.concat→writeFileSync→moveSync 到静态目录 | 近乎原样抄（fs-extra→原生 fs）；**补合并后 md5 校验（原代码没有）** |
| 进度 | use-upload.ts:62-85 客户端 1s 轮询 | 上传段百分比减半，合并完成=100 | 改 WS 推送或 HTTP GET |
| P2P 原语 | src/utils/network/webRTC.ts:522-529 dataChannelSendBlob | readyState 检查+裸 send(blob)，无分片无 ack | 仅参考；rsp 走现有 WS 二进制帧，需自加 seq/ack |

依赖处置：spark-md5→node:crypto；七牛（QiniuUtils/getToken/prefetch/CDN 监控）全删，走 IS_UPLOAD_SERVER 本地分支（:154、168、322）；MySQL qiniuDataService→删或 SQLite；Redis→内存 Map；fs-extra→原生 fs。原实现缺陷须修：无合并后校验、无单片校验、并行无并发上限、percentage===50 触发合并依赖响应顺序（应改「全部片到齐」判定）。

## 2. 延迟/稳定性对比 rsp

billd 链路：采集→浏览器 WebRTC（UDP/RTP+GCC 拥塞控制+NACK/FEC+jitter buffer）→解码。仓库无实测数据（doc/性能测试.md 是空模板），LAN 玻璃到玻璃经验值约 100–200ms，**劣于 rsp p50≈30ms**；但 WAN 丢包下 WebRTC 抗丢包优于 rsp 裸 WS（TCP 队头阻塞）。控制链路 billd 无 ack 无闭环测量，rsp 72–88ms 闭环+seq/ack 明显更可靠。

billd 更强点→rsp 落点（均 S 级）：
- maxBitrate 热更：webRTC.ts:147-176，encodings[0].maxBitrate=1000*kbps、值不变跳过→rsp FFmpeg 码率热更。
- contentHint+applyConstraints：src/utils/index.ts:40-97（ideal frameRate/height；motion/text/detail）→rsp 画质模式。
- loss/rtt 监测：webRTC.ts:76-119，1s getStats，loss=packetsLost/packetsReceived、rtt=currentRoundTripTime*1000→rsp /stats+自动降画质。
- 睡眠恢复：electron-main/index.ts:1242 powerMonitor→src/views/remote/index.vue:564 handleCloseAll→agent resume 重建采集/编码器。
- 防熄屏：electron-main/index.ts:362 powerSaveBlocker('prevent-display-sleep')→SetThreadExecutionState。

billd 更弱点（确认 rsp 已避开）：unordered+maxRetransmits:3 控制通道（webRTC.ts:558）↔rsp 有序 WS+seq/ack；click 不带坐标（electron-main/index.ts:875/906）↔rsp frame 坐标换算；Ctrl 组合键只 press 不 release（src/views/webrtc/index.vue:441、876、903）↔rsp 断开补 key-up。rsp 剩余短板：WAN 无拥塞控制/FEC，可借 GCC 思路做自适应降画质。

## 3. 画质参数协议（可直接抄给 rsp 查看器 UI）

src/hooks/use-rtcParams.ts:6-165 五组预设档位，MIT 原样可抄：码率 [1,10,1000,2000,3000,4000]kbps（:6-57）；帧率 [1,10,20,30,60,120]（:58-89）；分辨率 [360,540,720,1080,1440,2160]P（:90-121）；videoContentHint ['',motion,text,detail]（:122-143）；audioContentHint ['',music,speech,speech-recognition]（:144-165，rsp 无音频可删）。线路协议：src/views/webrtc/index.vue:523-597 watch→dataChannelSend changeMaxBitrate/changeMaxFramerate/changeResolutionRatio/changeVideoContentHint；被控 src/views/remote/index.vue:372-437 接收执行。rsp 落点：control.ws 增 set_quality{bitrate,fps,height,hint}，agent 映射 FFmpeg 参数，UI 档位照抄；S 级。
