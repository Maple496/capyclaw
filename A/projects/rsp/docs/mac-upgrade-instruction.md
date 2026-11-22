# 给被控端（Mac）会话的修复指令 —— 直接整段复制粘贴过去

> 你是 `@local/remote-screen` 被控端插件的维护者。控制端（RSP/1）已就绪 H.264 增量通道，
> 现在需要你在**被控端**做增量升级，把画面从「每帧临时抓屏 + 软件 JPEG」改成
> 「持久采集 + 硬件 H.264」，达到 ToDesk 级实时。**只增不改**：现有 JPEG 端点与操控通道全部保持不变。

## 0. 背景与诊断（控制端实测，同一台 Mac）

- 现状 `WS /screen.ws`（JPEG）：有效 **1.4 fps**、帧间隔 p50 **623 ms**、单帧 ~300 KB。
- 根因：每帧 spawn 一次 `screencapture` CLI + 软件 JPEG 编码（~0.6–0.8 s/帧）。`hello.fps=15` 只是上限声明。
- 对照（ffmpeg 持久采集 + 硬件 H.264，同分辨率）：**25.8 fps**、p50 **18 ms**、~18 KB/帧。
- 结论：瓶颈在被控端采集/编码，必须改这里。网络/控制端不是瓶颈。

## 1. 目标与验收标准（必须全部满足）

1. 新增 `WS /screen.h264.ws`（与现有 screen 通道同一监听口（8765）、同令牌鉴权），持续变化下 **≥25 fps**、帧间隔 p50 **≤50 ms**。
2. 新观众连接 **≤1 s** 内起播（先补发 SPS/PPS/IDR）。
3. 现有 `GET /info`、`GET /screen`(MJPEG)、`WS /screen.ws`(JPEG)、`POST /control`、`WS /control.ws` 的
   名称/类型/语义**零改动**，原有 RSP/1 符合性测试全部仍通过。
4. 零 h264 观众时**停止 ffmpeg**（节能）；≥1 观众时持久运行；进程崩溃自动重启。
5. 无 WebCodecs/旧控制端连接时不受影响（它们继续走 JPEG）。

## 2. 增量协议契约（RSP/1 §7.3 新增端点、§7.6 新 format，均合规）

`WS /screen.h264.ws?token=<token>`：
- 鉴权复用 §1：令牌错 → 握手 401 或关闭码 `4001`；常数时间比较。
- 升级后先一条 **TEXT** hello：
  `{"protocol":"rsp/1","kind":"hello","format":"h264","width":<逻辑宽>,"height":<逻辑高>,"fps":<目标>}`
- 之后每条 **BINARY** = 一段 **Annex-B H.264 NAL**（含起始码），无信封。SPS(7)/PPS(8)/IDR(5)/P(1)。
- 新观众连接时按顺序补发最近 `[SPS,PPS,IDR]`（GOP head）保证立即起播。
- 每 20 s 标准 Ping；忽略客户端消息；关闭码 `1001` 下线 / `1011` 引擎故障。
- `GET /info` **新增可选字段** `screen.codecs:["jpeg","h264"]`（旧控制端忽略未知字段，合规）。

## 3. 即插即用桥接代码（macOS，Node，`ws` 依赖你已有）

把下面模块放进被控端工程（如 `lib/h264-bridge.mjs`），在现有 http server 创建后调用
`attachH264Bridge(server, { token, width, height, fps:30, screenIndex })`。
它用 `noServer` WSS 只接管 `/screen.h264.ws` 的 upgrade，**不碰**其它路径。

```js
import { spawn } from 'node:child_process'
import { WebSocketServer } from 'ws'

export function attachH264Bridge(httpServer, opts = {}) {
  const { token = '', fps = 30, width = 1920, height = 1080, maxWidth = 1920,
          ffmpeg = 'ffmpeg', screenIndex = '1', bitrateKbps = 4000 } = opts
  const wss = new WebSocketServer({ noServer: true })
  const clients = new Set()
  let proc = null, buf = Buffer.alloc(0)
  let sps = null, pps = null, idr = null
  const stats = { frames: 0, bytes: 0, encoder: '', lastFrameAt: 0 }

  httpServer.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url, 'http://x')
    if (u.pathname !== '/screen.h264.ws') return // 其它路径交给原有 handler
    if (token && u.searchParams.get('token') !== token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
  })

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ protocol: 'rsp/1', kind: 'hello', format: 'h264', width, height, fps }))
    for (const n of [sps, pps, idr]) if (n) ws.send(n) // GOP head 起播
    clients.add(ws)
    ws.on('message', () => {}) // 忽略客户端消息
    const leave = () => { clients.delete(ws); if (!clients.size) stop() }
    ws.on('close', leave); ws.on('error', leave)
    if (!proc) start() // 按需采集
  })
  const ping = setInterval(() => { for (const ws of clients) if (ws.readyState === 1) ws.ping() }, 20000)

  const encArgs = (enc) => {
    const c = ['-c:v', enc, '-b:v', `${bitrateKbps}k`, '-maxrate', `${bitrateKbps}k`,
      '-bufsize', `${bitrateKbps * 2}k`, '-g', String(fps * 2), '-bf', '0', '-pix_fmt', 'yuv420p', '-f', 'h264']
    return enc === 'h264_videotoolbox' ? [...c, '-realtime', '1', '-allow_sw', '1']
      : [...c, '-preset', 'ultrafast', '-tune', 'zerolatency']
  }
  const pick = () => new Promise((res) => { // 真实试编码确认 videotoolbox 可用
    const p = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
      '-i', 'testsrc2=size=320x240:rate=30', '-frames:v', '5', '-c:v', 'h264_videotoolbox', '-f', 'null', '-'],
      { stdio: 'ignore' })
    const t = setTimeout(() => { try { p.kill('SIGKILL') } catch {} res(false) }, 4000)
    p.on('close', (c) => { clearTimeout(t); res(c === 0) }); p.on('error', () => { clearTimeout(t); res(false) })
  })
  async function start() {
    const enc = (await pick()) ? 'h264_videotoolbox' : 'libx264'; stats.encoder = enc
    const scale = width > maxWidth ? ['-vf', `scale=${maxWidth}:-2`] : []
    proc = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error',
      '-f', 'avfoundation', '-capture_cursor', '1', '-framerate', String(fps), '-i', `${screenIndex}:none`,
      ...scale, ...encArgs(enc), 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] })
    proc.stdout.on('data', onData)
    proc.on('close', () => { proc = null; if (clients.size) start() }) // 崩溃自愈
  }
  function stop() { if (proc) { try { proc.kill('SIGKILL') } catch {} proc = null } buf = Buffer.alloc(0) }

  function onData(d) {
    buf = Buffer.concat([buf, d])
    let idx
    while ((idx = findSC(buf, 0)) !== -1) {
      const next = findSC(buf, idx + 3)
      if (next === -1) break
      const nal = buf.subarray(idx, next); buf = buf.subarray(next)
      emit(nal)
    }
  }
  function emit(nal) {
    stats.bytes += nal.length
    const t = nalType(nal)
    if (t === 7) sps = nal
    else if (t === 8) pps = nal
    else if (t === 5 || t === 1) { if (t === 5) idr = nal; stats.frames++; stats.lastFrameAt = Date.now() }
    if (t === 7 || t === 8 || t === 5 || t === 1)
      for (const ws of clients) if (ws.readyState === 1) ws.send(nal)
  }
  return { stats, close() { clearInterval(ping); stop(); for (const ws of clients) ws.close(1001); wss.close() } }
}
function findSC(b, from) { for (let i = from; i + 3 < b.length; i++) { if (b[i] === 0 && b[i + 1] === 0 && (b[i + 2] === 1 || (b[i + 2] === 0 && b[i + 3] === 1))) return i } return -1 }
function nalType(n) { let i = 0; if (n[0] === 0 && n[1] === 0 && n[2] === 0 && n[3] === 1) i = 4; else if (n[0] === 0 && n[1] === 0 && n[2] === 1) i = 3; return n[i] & 0x1f }
```

## 4. 环境准备（macOS）

1. `brew install ffmpeg`（LGPL，独立进程调用，合规；**不要**链接 RustDesk/Sunshine/OBS 的 AGPL/GPL 代码）。
2. 屏幕录制权限：系统设置→隐私与安全性→屏幕录制，给运行 DSH/ffmpeg 的终端/App 授权。
3. 确定屏幕设备索引：`ffmpeg -f avfoundation -list_devices true -i ""`，
   找 `Capture screen 0` 对应的视频索引（常见为 `1` 或 `0`），填入 `screenIndex`。
4. 若 videotoolbox 试编码失败自动落 `libx264 ultrafast+zerolatency`（仍远快于现状）。

## 5. 集成与自检

1. 在现有 server `listen` 前调用 `attachH264Bridge(server, {...})`；`/info` 增加 `screen.codecs`。
2. 自测：起一个 WS 客户端连 `/screen.h264.ws?token=…`，收 hello(format=h264) + 二进制 NAL，
   统计 5 s 内帧数 → 应 ≥25 fps；断开后确认 ffmpeg 进程退出（节能）。
3. 回归：原有 JPEG/MJPEG/操控全部不变、原符合性测试通过。
4. 完成后告知控制端侧：被控端已支持 h264；控制端重启 DSH 后查看器自动切 H.264（左下 `H.264 Nfps`）。

## 6. 可选更优路线（原生，ToDesk 同构）

若不想依赖 ffmpeg：ScreenCaptureKit 持久帧流 → VideoToolbox 硬编
（`kVTCompressionPropertyKey_RealTime=true`、`AllowFrameReordering=false`、GOP≈2×fps）→ Annex-B 推同一 WS。
协议契约与验收标准不变。ffmpeg 路线是最快落地选择。
