/**
 * RSP 实时画面「被控端核心」参考实现 —— 提取自开源远程桌面的通用架构：
 *   持久采集流 → 硬件 H.264 编码 → Annex-B over WebSocket → 客户端硬解。
 *
 * 这正是 ToDesk / RustDesk / Sunshine / Moonlight 的低延迟核心：
 *   - 采集：持久屏幕流（macOS ScreenCaptureKit / Windows DXGI / ffmpeg avfoundation|gdigrab），
 *     绝不是每帧 spawn 一次 `screencapture` CLI（那是 ~0.5s/帧 的_naive_做法）。
 *   - 编码：操作系统硬件编码器（macOS VideoToolbox / NVIDIA NVENC / AMD AMF / Intel QSV），
 *     单帧 1–3ms；开源载体 = ffmpeg/libavcodec（LGPL，可动态链接/独立进程使用）。
 *   - 传输：低延迟二进制流（这里用 WS；生产可换 WebRTC/UDP+FEC）。
 *   - 解码：浏览器 WebCodecs VideoDecoder（硬件解码，免费）或客户端硬解。
 *
 * 本模块用 ffmpeg 作为「开源核心」的载体（独立进程，LGPL 合规），自动挑选硬件编码器：
 *   macOS: h264_videotoolbox；Windows: h264_nvenc / h264_amf / h264_qsv / h264_mf；兜底 libx264。
 * 采集源 likewise：macOS avfoundation；Windows gdigrab；或合成 testsrc2（用于基准）。
 *
 * 对外暴露一个 RSP/1 **增量**端点（§7.3 允许新增端点，不改动冻结字段）：
 *   WS /screen.h264.ws?token=…  → 先 TEXT hello {protocol:'rsp/1',kind:'hello',format:'h264',width,height,fps}
 *                                 之后每条 BINARY = 一段 Annex-B H.264（含 SPS/PPS/IDR，可独立起播）。
 * 被控端主插件只需把本模块的 WS 服务挂到该路径（或把 ffmpeg 管道接进现有采集器）。
 */
import { spawn } from 'node:child_process'
import { WebSocketServer } from 'ws'

const HW_ENCODERS = ['h264_videotoolbox', 'h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_mf', 'libx264']

/** 探测 ffmpeg 可用的 H.264 编码器（硬件优先，且真实试编码 5 帧确认能跑，
 *  避免「-encoders 列表里有但驱动/API 不匹配跑不起来」，如旧 NVENC 驱动）。 */
export async function pickEncoder(ffmpeg = 'ffmpeg') {
  const list = await new Promise((resolve) => {
    const p = spawn(ffmpeg, ['-hide_banner', '-encoders'], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    p.stdout.on('data', (d) => { out += d })
    p.on('close', () => resolve(out))
    p.on('error', () => resolve(''))
  })
  for (const name of HW_ENCODERS) {
    if (!new RegExp(`\\b${name}\\b`).test(list)) continue
    const ok = await new Promise((resolve) => {
      const p = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'testsrc2=size=320x240:rate=30', '-frames:v', '5', '-c:v', name, '-f', 'null', '-'],
        { stdio: ['ignore', 'ignore', 'ignore'] })
      const t = setTimeout(() => { try { p.kill('SIGKILL') } catch { /* ignore */ } resolve(false) }, 4000)
      p.on('close', (code) => { clearTimeout(t); resolve(code === 0) })
      p.on('error', () => { clearTimeout(t); resolve(false) })
    })
    if (ok) return name
  }
  return 'libx264'
}

/** 平台默认采集源参数（持久流，非每帧 CLI）。 */
export function captureArgs({ platform = process.platform, fps, width, height, source }) {
  if (source === 'testsrc') {
    return ['-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=${fps}`]
  }
  if (platform === 'darwin') {
    // avfoundation 屏幕：'-i 1:none' 视设备索引而定；ScreenCaptureKit 原生更优（见 docs）。
    return ['-f', 'avfoundation', '-capture_cursor', '1', '-framerate', String(fps), '-i', '1:none']
  }
  if (platform === 'win32') {
    return ['-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', '1', '-i', 'desktop']
  }
  return ['-f', 'x11grab', '-framerate', String(fps), '-video_size', `${width}x${height}`, '-i', ':0']
}

/** 编码器低延迟参数（zerolatency / 低 GOP / 无 B 帧 / 实时码率）。 */
export function encoderArgs(encoder, { fps, width, height, bitrateKbps = 4000 }) {
  const common = ['-c:v', encoder, '-b:v', `${bitrateKbps}k`, '-maxrate', `${bitrateKbps}k`, '-bufsize', `${bitrateKbps * 2}k`,
    '-g', String(fps * 2), '-bf', '0', '-pix_fmt', 'yuv420p', '-f', 'h264']
  if (encoder === 'libx264') return [...common, '-preset', 'ultrafast', '-tune', 'zerolatency']
  if (encoder === 'h264_videotoolbox') return [...common, '-realtime', '1', '-allow_sw', '1']
  if (encoder === 'h264_nvenc') return [...common, '-preset', 'p1', '-tune', 'ull', '-rc', 'cbr']
  if (encoder === 'h264_amf') return [...common, '-usage', 'ultralowlatency', '-rc', 'cbr']
  return [...common, '-preset', 'veryfast', '-tune', 'zerolatency']
}

/**
 * 启动实时编码 + WS 分发。返回 {url,port,encoder,close,stats}。
 * stats: {frames, bytes, startedAt, lastFrameAt, fps} 供基准/诊断。
 */
export async function startRealtimeEncoder(opts = {}) {
  const {
    ffmpeg = 'ffmpeg', fps = 30, width = 1920, height = 1080,
    source, port = 0, token = '', bitrateKbps,
  } = opts
  const encoder = opts.encoder || await pickEncoder(ffmpeg)
  const args = [
    '-hide_banner', '-loglevel', 'error',
    ...captureArgs({ fps, width, height, source }),
    ...encoderArgs(encoder, { fps, width, height, bitrateKbps }),
    'pipe:1',
  ]
  const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const stats = { frames: 0, bytes: 0, startedAt: Date.now(), lastFrameAt: 0, encoder, fps: 0 }
  let stderr = ''
  proc.stderr.on('data', (d) => { stderr += d; if (stderr.length > 4000) stderr = stderr.slice(-4000) })

  const wss = new WebSocketServer({ port, host: '127.0.0.1' })
  await new Promise((r) => wss.once('listening', r))
  const realPort = wss.address().port
  const hello = JSON.stringify({ protocol: 'rsp/1', kind: 'hello', format: 'h264', width, height, fps })

  // 缓存最近一个 GOP 起点（SPS/PPS/IDR），让新观众能立即起播。
  let gopHead = []
  let inGopHead = true
  const clients = new Set()
  wss.on('connection', (ws, req) => {
    if (token) {
      const u = new URL(req.url, 'http://x')
      if (u.searchParams.get('token') !== token) { ws.close(4001, 'unauthorized'); return }
    }
    ws.send(hello)
    for (const chunk of gopHead) ws.send(chunk)
    clients.add(ws)
    ws.on('close', () => clients.delete(ws))
    ws.on('error', () => clients.delete(ws))
  })

  // Annex-B 起始码切分：把 stdout 流切成「一个完整 NAL 聚合段」广播。
  let buf = Buffer.alloc(0)
  proc.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    let idx
    while ((idx = findStartCode(buf, 3)) !== -1) {
      const next = findStartCode(buf, idx + 3)
      if (next === -1) break
      const nal = buf.subarray(idx, next)
      buf = buf.subarray(next)
      emitNal(nal)
    }
  })
  function emitNal(nal) {
    stats.bytes += nal.length
    const type = nalType(nal)
    if (type === 7 || type === 8) { inGopHead = true; gopHead = [nal]; stats.frames++; stats.lastFrameAt = Date.now() }
    else if (type === 5) { gopHead.push(nal); inGopHead = false; stats.frames++; stats.lastFrameAt = Date.now() }
    else if (!inGopHead) { /* P 帧直接转发 */ }
    if (type === 7 || type === 8 || type === 5 || type === 1) {
      for (const ws of clients) if (ws.readyState === 1) ws.send(nal)
    }
    const dt = (Date.now() - stats.startedAt) / 1000
    if (dt > 0) stats.fps = stats.frames / dt
  }

  return {
    url: `ws://127.0.0.1:${realPort}/screen.h264.ws`,
    port: realPort, encoder, stats,
    get stderr() { return stderr },
    close() { try { proc.kill('SIGKILL') } catch { /* ignore */ } try { wss.close() } catch { /* ignore */ } },
  }
}

function findStartCode(buf, from) {
  for (let i = from; i + 3 < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && (buf[i + 2] === 1 || (buf[i + 2] === 0 && buf[i + 3] === 1))) return i
  }
  return -1
}
function nalType(nal) {
  let i = 0
  if (nal[0] === 0 && nal[1] === 0 && nal[2] === 0 && nal[3] === 1) i = 4
  else if (nal[0] === 0 && nal[1] === 0 && nal[2] === 1) i = 3
  return nal[i] & 0x1f
}
