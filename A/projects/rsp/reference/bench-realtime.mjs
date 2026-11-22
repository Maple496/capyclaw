// 基准：参考实时编码器（ffmpeg 持久采集 + HW H.264）在本机的帧率/帧间隔。
// 用法: node reference/bench-realtime.mjs [fps] [seconds] [source]
import WebSocket from 'ws'
import { startRealtimeEncoder } from './realtime-encoder.mjs'

const fps = Number(process.argv[2] || 30)
const secs = Number(process.argv[3] || 5)
const source = process.argv[4] || 'gdigrab' // gdigrab=真实桌面; testsrc=合成

const enc = await startRealtimeEncoder({ fps, width: 1920, height: 1080, source: source === 'gdigrab' ? undefined : 'testsrc', bitrateKbps: 6000 })
console.log('encoder =', enc.encoder, '| url =', enc.url)

const ws = new WebSocket(`${enc.url}?token=`)
const gaps = []
let last = 0, frames = 0, bytes = 0, hello = null
const t0 = Date.now()
ws.on('message', (data, isBinary) => {
  if (!isBinary) { hello = JSON.parse(data.toString()); return }
  const now = Date.now()
  if (last) gaps.push(now - last)
  last = now; frames++; bytes += data.length
})
await new Promise((r) => setTimeout(r, secs * 1000))
ws.close(); enc.close()

gaps.sort((a, b) => a - b)
const p = (q) => gaps.length ? gaps[Math.min(gaps.length - 1, Math.floor(q * gaps.length))] : 0
const dur = (Date.now() - t0) / 1000
console.log(JSON.stringify({
  hello, encoder: enc.encoder, source,
  measuredFps: +(frames / dur).toFixed(1),
  frames, avgKbps: Math.round(bytes / dur / 128),
  gapMs: { p50: p(0.5), p90: p(0.9), max: gaps[gaps.length - 1] || 0 },
  encoderStatsFps: +enc.stats.fps.toFixed(1),
}, null, 2))
if (enc.stderr) console.log('ffmpeg stderr:', enc.stderr.slice(0, 500))
