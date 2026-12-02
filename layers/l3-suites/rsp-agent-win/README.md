# @local/rsp-agent-win

RSP/1 **被控端**插件（Windows）。安装启用后，本机成为一个可被 RSP 远程屏幕工作台
（或任何 rsp/1 控制端）观察与操控的目标设备。本机也可以同时作为自己的控制端，
形成「自己控制自己」的 computer-use 闭环。

## 特性
- **零运行时依赖**：`node:http` + `node:crypto` + 手写 RFC6455 WebSocket 服务。
- **实时画面**：FFmpeg 持久采集，JPEG（默认 1280 宽 / 15fps，静止去重）+ H.264
  （默认 1080p / 30fps，自动探测 nvenc/amf/qsv/mf/libx264）。有观众才起进程，
  最后一个观众离开后宽限停止。
- **低延迟注入**：常驻 `SendInput` 助手（PerMonitorV2 DPI 感知），stdin/stdout JSON
  行协议，按 id 关联并实测注入往返延迟。默认优先**编译版 C# 助手**
  `lib/RspInputHost.exe`（`/optimize+` 编译，helper 执行 ~0.5ms），缺失或启动失败
  自动回退 PowerShell 泵（`lib/input-helper.ps1`，解析/分发/计时已下沉到内嵌
  编译 C#，~2ms）。`input.helper` 可强制 `exe` / `powershell` / `auto`（默认）。
- **协议合规**：严格实现 rsp/1（/info、/screen MJPEG、/screen.ws、/screen.h264.ws、
  /control.ws、POST /control），§5 事件校验、§5.5 断线自动补 up、token 鉴权。
- **性能诊断**：`GET /stats`（鉴权）暴露注入延迟分位数、采集 fps、去重数、编码器。

## 端点（默认回环监听 8765）
| 路径 | 说明 |
|---|---|
| `GET /info` | 协议/屏幕/操控/引擎状态（鉴权） |
| `GET /screen` | MJPEG 实时流（鉴权） |
| `WS /screen.ws` | hello + 二进制 JPEG 帧（鉴权） |
| `WS /screen.h264.ws` | hello + Annex-B NAL（鉴权，需可用编码器） |
| `WS /control.ws` | 注入事件，seq/ack，断线补 up（鉴权） |
| `POST /control` | 单事件注入降级通道（鉴权） |
| `GET /stats` | 性能诊断（鉴权） |

## 配置（cordis.patch.yml 的 config）
`host`(127.0.0.1) `port`(8765) `maxWidth`(1280) `jpegFps`(15) `h264Fps`(30)
`h264.bitrateKbps`(4000) `h264.maxWidth`(1920) `jpegQuality`(4)
`control.enabled`(true) `input.helper`(`auto`|`exe`|`powershell`) `hostDir`
(`~/.dsh-rsp-agent`) `token`(自动生成并持久化) `ffmpeg`(自动探测) `graceMs`(4000)。

## 令牌
首次启动生成随机 token，存于 `hostDir/agent.json`。控制端用 `?token=` 或
`Authorization: Bearer` 携带。本机自控：控制端的目标库（`~/.dsh-rsp/targets.json`）里已记住该目标（本机默认回环地址，端口取 `agent.json` 里的实际端口），无参 `rsp_connect` 即可；需要手工连时读 `agent.json` 的 token，端口以实际配置为准。

## 挂载（随宿主启动）
把本包装进 profile 的 `dsh.profile.bundles` **不够**：capyclaw 重写 bundle 列表时会把
out-of-scope 的本地插件丢掉，agent 就不再随宿主启动（自控 `rsp_connect` 会一直撞空）。
持久挂载点放 profile 的 patch 层 `cordis.patch.yml`（capyclaw 不改它）：

```yaml
- insert:
    - id: rsp-agent-win
      name: "@local/rsp-agent-win"
      config: { host: "127.0.0.1", port: 8797, maxWidth: 1920 }
```

宿主重启后 agent 1~2s 内开始监听（启动日志带 `startup=NNNms`）；控制端在自控目标上对「连接被拒」有 15s 重试，
端口被旧实例占住（`EADDRINUSE`）时不直接放弃：每 2s 重试一次、共 15 次，旧实例退干净后自动接管。
再失败会报 `agent_starting`（而不是裸 `fetch failed`）。agent 自身的「apply→listening」
耗时打在 listening 日志的 `startup=…ms` 上；若它很大，说明慢在初始化而不是加载。

## 测试 / 基准
```
node --test --test-isolation=none test/*.test.mjs   # 协议符合性（真实 RspClient 对拍）
node scripts/run-local.mjs --port 8798              # 起一个临时被控端（自带令牌）
node scripts/quality-smoke.mjs                      # 画质旋钮冒烟
```

详见 [docs/DETAIL.md](docs/DETAIL.md)。
