# macOS 被控端（RSP agent）— 单一真源跨平台方案

状态：**darwin 后端已实现并通过 Windows 侧纯函数/路由单测；真实采集与注入待在 Mac 上验证（用户负责）**。
本方案不新建分叉包：`@local/rsp-agent-win` 演进为单一真源跨平台 agent，Windows/macOS 共用
`capture.mjs` / `input.mjs` / `agent.mjs` / `protocol.mjs` / `ws.mjs`（全部平台无关，零改动），
平台知识只隔离在两个可替换后端里——与 caption-map 的跨平台范式一致。

## 架构

```
index.js (宿主插件入口)
  └─ lib/platform.mjs            ← 新增：平台路由（win32 / darwin / 其它→显式不支持）
       ├─ win32:  lib/pipeline.mjs          ddagrab/gdigrab + nvenc/amf/qsv/MF + RspInputHost.exe(SendInput)
       └─ darwin: lib/pipeline-darwin.mjs   avfoundation + h264_videotoolbox/libx264
                  lib/input-helper-darwin.swift → RspInputHost.darwin (CGEvent)
```

- **采集**：`capture.mjs:59` 已有 `opts.pipeline` 注入缝。darwin pipeline 实现完全相同的接口
  （DEFAULTS / resolveFfmpeg / selectSource / selectChannels / buildChannelArgs / targetDims），
  drop-in，CaptureEngine 零改动。ffmpeg 进程生命周期、JPEG SOI/EOI 与 Annex-B 切帧、GOP 缓存、
  看门狗全部复用。
- **输入**：`input.mjs` 的泵只认「可执行文件 + stdin/stdout JSON 行协议」。Swift helper 严格复刻
  `input-helper.ps1` 的协议（hello / mouse / key / text / screen / power / ping / batch，
  batch/screen 双行输出语义一致），以 `helper:'exe'` + `exePath` 接入，input.mjs 零改动。
- **darwin 无 GPU-direct**：avfoundation 读回到系统内存（不像 ddagrab 的 D3D11 纹理），
  硬编解码优势在 VideoToolbox 编码器；gpuScale/gpuDirect 恒 false。
- **防熄屏**：IOPMAssertionCreateWithName(PreventUserIdleDisplaySleep) 替代 SetThreadExecutionState，
  走同一 `power` 命令，keepAwake 逻辑零改动。
- **强制唤醒**（`lib/wake.mjs`，`wake` 命令）：防熄屏只能「保持亮」，唤不醒已息屏的 Mac。
  agent 收到 `wake` 事件（或观众接入而黑屏时自动）→ `caffeinate -u -t <sec>` 声明用户活动、
  立即点亮显示器，随后 `power awake` 保持。系统级实现，**不依赖 Swift helper 重编**，旧 helper 也生效。
  控制端 `rsp_wake` 工具 / `RspClient.wake()` 门控 `features.wake`；只点亮不解锁（锁屏仍需用户解锁）。
- **几何**：NSScreen.main.frame 逻辑点，单主屏、左上原点（与 Windows agent 相同约定）。
  Retina 由 avfoundation 输出物理像素、scale 到 maxWidth 处理。多显示器虚拟桌面是后续项。

## Mac 上的一次性准备

1. **ffmpeg**（含 avfoundation + h264_videotoolbox）：
   ```bash
   brew install ffmpeg
   ```
2. **编译输入 helper**（需 Xcode Command Line Tools：`xcode-select --install`）：
   ```bash
   bash scripts/build-input-darwin.sh
   # 产物 lib/RspInputHost.darwin；脚本自带 hello/ping 握手冒烟测试
   ```
3. **TCC 双授权**（系统设置 → 隐私与安全性）：
   - **屏幕录制**：授予运行 DSH 宿主的应用（终端/DSH.app）→ 采集必需；
   - **辅助功能**：授予同一宿主应用（CGEvent 注入经它派发；若系统单独提示 RspInputHost.darwin 也一并授予）。
   授权后需重启宿主进程才生效。
4. **确定屏幕索引**（多显示器或默认索引不对时）：
   ```bash
   ffmpeg -f avfoundation -list_devices true -i ""
   # 找 "Capture screen N"，把 N 配到 config.avfoundationScreenIndex（默认 1）
   ```

## index.js 集成补丁（WIP 收尾后应用，约 15 行）

当前 index.js 处于另一会话的采集/性能 WIP 中，**本方案只新增文件，未动它**。收尾后按下面最小补丁接线：

```js
// 1) 顶部 import 区追加：
import { resolvePipeline, resolveInputHelper } from './lib/platform.mjs';

// 2) async IIFE 内、stageInputExe 之前：
const platformPipeline = await resolvePipeline({ avfoundationScreenIndex: config.avfoundationScreenIndex });
if (platformPipeline) {
  // darwin 的 DEFAULTS 与 Windows 同值，仅 captureSource 不同（avfoundation）
  capOpts.captureSource = config.captureSource ?? platformPipeline.DEFAULTS.captureSource;
}

// 3) InputEngine 构造（替换现 :112-113 两行）：
let inputOpts;
if (process.platform === 'darwin') {
  const h = resolveInputHelper({ hostDir, libDir: fileURLToPath(new URL('./lib/', import.meta.url)) });
  if (!h.supported) logger.warn('[rsp-agent] ' + h.reason + ' | build: ' + h.buildHint);
  inputOpts = { logger, helper: 'exe', exePath: h.exePath }; // 未编译→start 失败→仅画面不可控，不崩
} else {
  const stagedExe = stageInputExe(hostDir, logger); // Windows 原逻辑原样保留
  inputOpts = { logger, helper: config.input?.helper ?? 'auto', exePath: stagedExe ?? undefined };
}
input = new InputEngine(inputOpts);

// 4) CaptureEngine 构造（现 :126-133）追加一个字段：
capture = new CaptureEngine({
  ...capOpts,
  pipeline: platformPipeline ?? undefined,   // ← 新增；win32 传原 pipeline，行为不变
  screen: input.screen,
  // …其余原样
});
```

配套（同一补丁批次）：
- `package.json`：`dsh.platform` 改 `"both"`；包名可顺势更名 `@local/rsp-agent`（保留旧名空壳防老配置报错，照 caption-map-macos 先例）。
- `cordis.patch.yml` 的 Windows 画质基因（mfScenario/mfRateControl/gpuDirectFps 等）在 darwin 惰性无害，无需分平台文件。
- Windows 路径完全不受影响：platform.mjs 在 win32 返回原 pipeline，stageInputExe/UIPI 逻辑原样。

## 验证清单（Mac 侧，用户执行）

1. `node test/pipeline-darwin.test.mjs && node test/platform.test.mjs`（纯函数，应 15/15 绿）。
2. helper 握手：`printf '{"id":1,"cmd":"ping"}\n' | lib/RspInputHost.darwin`
   → 首行 `{"kind":"hello","width":…}`，次行 `{"id":1,"ok":true,…}`。
3. 采集冒烟（授权后）：
   ```bash
   ffmpeg -f avfoundation -framerate 30 -capture_cursor 1 -i "1:none" -frames:v 30 -c:v h264_videotoolbox -realtime true -f null -
   ```
   无权限报错、30 帧完成即通。
4. 起 agent（WIP 收尾后用 scripts/run-local.mjs 或宿主加载），控制端 `rsp_connect` → `rsp_screen`：
   - JPEG 画面出图；`/info` 报 avfoundation + h264_videotoolbox；
   - 目标 ≥25fps、p50≤50ms（docs/mac-upgrade-instruction.md 的验收线）；
   - `rsp_mouse` 点击 / `rsp_text` 中文输入 / `rsp_key` Cmd+C（MetaLeft=Command）逐项验证；
   - 断开后防熄屏解除（pmset -g assertions 可见 RSP agent active 消失）。
5. 回归：Windows 侧 `node --test test/*.test.mjs` 全量（WIP 收尾后），确认 win32 路径零变化。

## 已知限制 / 后续

- 单主屏逻辑坐标；多显示器（虚拟桌面 vx/vy/vw/vh）待后续。
- avfoundation 无零读回 GPU-direct；中期可选原生 ScreenCaptureKit+VideoToolbox（14+）进一步降延迟，
  参考 docs/mac-upgrade-instruction.md:138-142 与 docs/borrow-plan-2026-11-23.md §5。
- Swift helper 无法在 Windows 交叉编译/验证；本仓只保证协议同构 + 纯函数测试，真机验证归 Mac 侧。
- Linux 后端未实现：platform.mjs 显式返回 null（不猜 Windows 参数），留扩展位。

## 新增文件清单（本方案全部产出，均不触碰 WIP）

| 文件 | 作用 |
|---|---|
| lib/pipeline-darwin.mjs | darwin 采集/编码 pipeline（drop-in 接口） |
| lib/input-helper-darwin.swift | CGEvent 输入 helper（同 JSON 行协议） |
| lib/platform.mjs | 平台路由（pipeline + input helper 发现） |
| scripts/build-input-darwin.sh | Mac 构建脚本（含握手冒烟） |
| test/pipeline-darwin.test.mjs | 8 例：argv 组装/选择梯子/索引注入 |
| test/platform.test.mjs | 7 例：路由/helper 发现/接口parity |
| docs/MACOS-AGENT.md | 本文档 |
