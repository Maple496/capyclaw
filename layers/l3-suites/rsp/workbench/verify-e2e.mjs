// 端到端验证（经宿主代理）：读 /api/screen.h264 同时制造屏幕变化，统计帧率。
// 用法: RSP_TOKEN=<token> node verify-e2e.mjs [base] [mac]（mac 也可用环境变量 RSP_MAC）
const base = process.argv[2] || process.env.RSP_BASE || 'http://127.0.0.1:3398/capyclaw/rsp'
const token = process.env.RSP_TOKEN
const mac = process.argv[3] || process.env.RSP_MAC || ''
const res = await fetch(base + '/api/screen.h264')
console.log('proxy', res.status, res.headers.get('x-rsp-format'))
if (res.status !== 200) process.exit(1)
const reader = res.body.getReader()
let buf = Buffer.alloc(0), frames = 0, bytes = 0, nals = 0
const gaps = []; let last = 0
const findSC = (b, from) => { for (let i = from; i + 3 < b.length; i++) { if (b[i] === 0 && b[i + 1] === 0 && (b[i + 2] === 1 || (b[i + 2] === 0 && b[i + 3] === 1))) return i } return -1 }
const nalType = (n) => { let i = 0; if (n[0] === 0 && n[1] === 0 && n[2] === 0 && n[3] === 1) i = 4; else if (n[0] === 0 && n[1] === 0 && n[2] === 1) i = 3; return n[i] & 0x1f }
const move = (i) => {
  const a = i / 8
  const x = 960 + Math.round(200 * Math.cos(a)), y = 540 + Math.round(200 * Math.sin(a))
  return fetch(`${mac}/control?token=${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cmd: 'mouse', action: 'move', x, y }) }).catch(() => {})
}
const t0 = Date.now()
let i = 0
const mover = mac ? setInterval(() => move(i++), 40) : null
if (!mac) console.error('未配置 RSP_MAC，跳过画面变化（只验证拉流）')
const timer = setTimeout(() => reader.cancel().catch(() => {}), 6000)
try {
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.length
    buf = Buffer.concat([buf, Buffer.from(value)])
    let idx
    while ((idx = findSC(buf, 0)) !== -1) {
      const next = findSC(buf, idx + 3)
      if (next === -1) break
      const nal = buf.subarray(idx, next); buf = buf.subarray(next)
      nals++
      const t = nalType(nal)
      if (t === 1 || t === 5) { const now = Date.now(); if (last) gaps.push(now - last); last = now; frames++ }
    }
  }
} catch { /* cancel */ }
clearTimeout(timer); clearInterval(mover)
const dur = (Date.now() - t0) / 1000
gaps.sort((a, b) => a - b)
const p = (q) => gaps.length ? gaps[Math.floor(q * (gaps.length - 1))] : -1
console.log(JSON.stringify({ dur: +dur.toFixed(1), nals, frames, fps: +(frames / dur).toFixed(1), kbps: Math.round(bytes * 8 / dur / 1000), gapP50: p(0.5), gapP90: p(0.9) }))
