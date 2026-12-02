# RSP capture 核心稳定性修复清单（待接手）

状态（2026-11-23）：另一会话正在改 `layers/l3-suites/rsp-agent-win/{index.js,lib/capture.mjs,lib/pipeline.mjs,scripts/run-local.mjs}`、
`layers/l3-suites/rsp/workbench/lib/client.mjs` 并新增 `scripts/evolve.mjs`。**接手前提**：这些文件的 WIP 已提交或明确收尾
（`git status` 中不再出现它们的未提交改动），避免同文件并发覆盖。本清单只描述意图与验收，不预设补丁文本。

## 已落地（不撞车部分，勿重复做）
- profile `cordis.patch.yml` 的 `rsp-agent-win` 配置覆盖：jpegFps 15 / jpegQuality 5 / h264Fps 55 / gpuDirectFps 55 /
  bitrateKbps 8000 / gopSeconds 1 / bufMult 1 / mfScenario video_conference / mfRateControl u_vbr（重启生效）。
- `lib/agent.mjs:25` jpegFps 兜底 15→30（对齐 pipeline 默认）。
- `rsp/workbench/lib/workbench.mjs` 导出 `h264ProxyChunk(res,cleanup,maxBuffered=64MB)` 背压 + `test/proxy-backpressure.test.mjs`（5 例）。
- `scripts/bench-with-cpu.mjs`：bench-loop 包装器，补 CPU 持续核数采样（capture=命令行含 ddagrab）。

## 修复项（按收益排序）
1. **fps 统计假象** `lib/capture.mjs:192-196`：按 stdout chunk 计 fps（一 chunk 可含 2 帧）⇒ /stats 显示 2:1 假丢帧。
   改按解析出的帧/NAL 计数；验收：/stats fps 与 bench 实测帧率一致（±5%）。
2. **重启退避与黑名单** `lib/capture.mjs:169`（固定 1s 重启）+ `:160`（存活>3s 清零 earlyFails ⇒ 黑名单永不触发）：
   指数退避（1s→2s→4s→…上限 30s）+ 连续早失败计数不被长存活清零误重置；验收：注入连续 crash 时重启间隔递增且最终进黑名单降级。
3. **编码器重选失败永久熄火** `lib/capture.mjs:185`：`_reselectEncoder` 抛错 ⇒ encoder=null 不再恢复。
   catch 后回退上一可用编码器或 scheduled 重试；验收：注入重选失败后通道仍出帧。
4. **孤儿 ffmpeg** `lib/capture.mjs:241`（start().then(spawn)）+ `:143`（无 viewers 检查）：
   spawn 前检查引擎已 stop / 无观众则不 spawn；stop 时 kill 在途 spawn；验收：快速 start/stop 循环后无残留 ffmpeg 进程。
5. **h264 断后不重连** `rsp/workbench/lib/client.mjs:192`：agent 侧 `lib/agent.mjs:193-197` 缓冲>64MB terminate 后
   客户端 h264 通道永久丢。参照同文件 screen.ws `:239-250` 的重连模板补 h264 重连（退避+上限）；
   验收：注入 terminate 后 h264 在 ≤5s 恢复出帧。**注意**：当前 agent.test 的 `screen.ws hello` 失败
   （client.hello 为 null，agent.test.mjs:110）疑似该文件 WIP 引入，接手时先复跑确认。
6. **DDA 会话耗尽毒化探测缓存** `lib/hwprobe.mjs:316`：运行期 reprobe 与生产观众竞争 DDA（第 3 个打开者 exit-16
   "Too many open duplication sessions"）⇒ 假失败写入缓存。reprobe 失败且错误为 DDA 耗尽时不写缓存/保留旧值；
   验收：生产观众在线时 reprobe 不降级 gpuDirect/gpuScale 判定。
7. **jpeg 通道 CPU 根治（可选，需干净 DDA 环境）** `lib/pipeline.mjs` 缩放器选择：gpuScale=false 时试 scale_vulkan
   兜底（4K BGRA 回读 33.2MB/帧 + CPU scale 是 jpeg ≈0.7-1 核的主因）；探测失败回退现状；
   验收：bench-with-cpu capture 核数再降且 p99 回归 ≤10ms。
8. **GA fitness 缺 CPU 项** `scripts/evolve.mjs:118-127`：加入 bench-with-cpu 的 capture 核数作为罚项
   （权重与延迟项同量级），否则调参器不会朝"降计算压力"方向进化。
9. **默认值漂移防线**：pipeline 默认与 agent 兜底已对齐；加一条单测断言两处默认一致，防再漂移。
10. **背压已修（workbench 侧）**：agent 侧 terminate 阈值与 workbench 断流阈值同为 64MB，保持同步即可，无需再改。

## 验证流程（接手后）
1. 复跑基线：`node --test layers/l3-suites/rsp-agent-win/test/*.test.mjs` 与 rsp workbench 全量（当前 69/69）。
2. 隔离 bench（暂停生产观众 rsp_disconnect，避免 4 路 4K DDA 竞争）：
   `node scripts/bench-with-cpu.mjs --seconds 15 --clicks 15 --stability 30 --jpegfps 15 --h264fps 55 --gpudirectfps 55 --bitrate 8000 --gop 1 --bufmult 1 --mfscenario video_conference --mfrate u_vbr`
3. 判定：capture 持续核数对比旧 bundle ≈1.9 ↓≥30%；glass-to-glass p99 回归 ≤10ms；jpeg fps ≥0.95×目标；
   30s 内 >200ms 间隙 = 0；控制闭环 p99 <150ms。
4. 每项修复配"旧 FAIL→新 PASS"双向测试；全绿后提交并重组装受影响 suite（若涉及 workbench）。
