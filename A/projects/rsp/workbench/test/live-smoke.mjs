/**
 * 活体冒烟：把「真实安装在宿主里的 rsp-workbench」指向一个规范一致的 mock 被控端，
 * 通过宿主的 HTTP/MCP 面驱动全部工具，验证部署本身端到端可用（区别于进程内单测）。
 * 运行：node test/live-smoke.mjs [hostBase]   （默认 http://127.0.0.1:8046）
 * mock 与脚本同进程，可直接读 mock.events 断言被控端实际收到的事件。
 */
import { createMockRspServer } from './mock-server.mjs'
import { jpegSize } from '../lib/client.mjs'

const HOST = process.argv[2] || 'http://127.0.0.1:8046'
const WB = HOST + '/capyclaw/rsp'
const results = []
const check = (name, cond, extra = '') => { results.push({ name, ok: !!cond, extra }); console.log(`${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function jget(path) { const r = await fetch(WB + path); return { status: r.status, body: await r.json().catch(() => null) } }
async function jpost(path, obj) {
  const r = await fetch(WB + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) })
  return { status: r.status, body: await r.json().catch(() => null) }
}
let mcpId = 0
async function mcp(name, args) {
  const r = await fetch(WB + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++mcpId, method: 'tools/call', params: { name, arguments: args } }),
  })
  const j = await r.json().catch(() => null)
  return j?.result ?? j
}
const textOf = (res) => (res?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
const parseMeta = (res) => { try { return JSON.parse(textOf(res)) } catch { return null } }

const mock = await createMockRspServer({})
console.log(`mock 被控端: ${mock.url}  logical=${mock.logical.width}x${mock.logical.height} frame=${mock.frame.width}x${mock.frame.height}`)
console.log(`宿主工作台: ${WB}\n`)

try {
  // 1. 连接（persist:false 不落盘目标）
  const conn = await jpost('/api/connect', { url: mock.url, token: mock.token, name: 'live-smoke', persist: false })
  check('connect 200 + protocol rsp/1', conn.status === 200 && conn.body?.info?.protocol === 'rsp/1', `status=${conn.status}`)
  await sleep(400) // 等首帧
  const st = await jget('/api/status')
  check('status connected', st.body?.connected === true, JSON.stringify(st.body?.client?.logical || {}))

  // 2. 抓帧（MCP rsp_screen）
  const screen = await mcp('rsp_screen', { save: false })
  const hasImage = (screen?.content || []).some((c) => c.type === 'image' && c.mimeType === 'image/jpeg')
  const meta = parseMeta(screen)
  check('rsp_screen 内联 JPEG', hasImage)
  check('rsp_screen 坐标换算 scale=2', meta?.frameToLogicalScale?.x === 2 && meta?.frameToLogicalScale?.y === 2, JSON.stringify(meta?.frameToLogicalScale || {}))

  // 3. 鼠标点击：frame(480,270) → logical(960,540)
  const click = await mcp('rsp_mouse', { action: 'click', x: 480, y: 270, space: 'frame' })
  check('rsp_mouse click ok', !click?.isError, textOf(click).slice(0, 120))
  // 4. 键盘快捷键 Cmd+A（成对 down/up）
  await mcp('rsp_key', { action: 'down', code: 'KeyA', modifiers: ['cmd'] })
  await mcp('rsp_key', { action: 'up', code: 'KeyA', modifiers: ['cmd'] })
  // 5. 文本（Unicode 注入）
  await mcp('rsp_text', { text: '你好，世界' })
  // 6. 拖拽：frame(100,100)→(300,200) = logical(200,200)→(600,400)
  await mcp('rsp_drag', { fromX: 100, fromY: 100, toX: 300, toY: 200, steps: 4, space: 'frame' })
  // 7. 批处理滚轮
  await mcp('rsp_batch', { events: [{ cmd: 'mouse', action: 'scroll', dx: 0, dy: 120 }] })
  await sleep(200)

  // 断言被控端实际收到的事件
  const ev = mock.events
  const clickEv = ev.find((e) => e.cmd === 'mouse' && e.action === 'click')
  check('被控端收到 click@(960,540)', clickEv && clickEv.x === 960 && clickEv.y === 540, JSON.stringify(clickEv || null))
  const kd = ev.find((e) => e.cmd === 'key' && e.action === 'down' && e.code === 'KeyA')
  const ku = ev.find((e) => e.cmd === 'key' && e.action === 'up' && e.code === 'KeyA')
  check('被控端收到 KeyA down+up（cmd）', kd && ku && JSON.stringify(kd.modifiers) === '["cmd"]', JSON.stringify(kd?.modifiers || []))
  const txt = ev.find((e) => e.cmd === 'text')
  check('被控端收到文本「你好，世界」', txt && txt.text === '你好，世界', JSON.stringify(txt?.text || ''))
  const downs = ev.filter((e) => e.cmd === 'mouse' && e.action === 'down')
  const ups = ev.filter((e) => e.cmd === 'mouse' && e.action === 'up')
  const moves = ev.filter((e) => e.cmd === 'mouse' && e.action === 'move')
  const dragDown = downs.find((e) => e.x === 200 && e.y === 200)
  const dragUp = ups.find((e) => e.x === 600 && e.y === 400)
  check('拖拽 down@(200,200) up@(600,400) + 中间 move', dragDown && dragUp && moves.length >= 3, `down=${!!dragDown} up=${!!dragUp} moves=${moves.length}`)
  const scroll = ev.find((e) => e.cmd === 'mouse' && e.action === 'scroll')
  check('被控端收到 scroll dy=120', scroll && scroll.dy === 120, JSON.stringify(scroll || null))

  // 8. /api/frame 直出 JPEG
  const fr = await fetch(WB + '/api/frame')
  const buf = Buffer.from(await fr.arrayBuffer())
  const size = jpegSize(buf)
  check('/api/frame JPEG 960x540', fr.status === 200 && buf[0] === 0xff && buf[1] === 0xd8 && size?.width === 960 && size?.height === 540, `${fr.status} ${size?.width}x${size?.height}`)

  // 9. /api/screen.mjpg 代理（令牌留服务端）
  const mj = await fetch(WB + '/api/screen.mjpg')
  const reader = mj.body.getReader()
  const { value } = await reader.read()
  await reader.cancel()
  const head = Buffer.from(value || []).toString('latin1')
  check('/api/screen.mjpg multipart 代理', mj.status === 200 && head.includes('--rspframe') && head.includes('image/jpeg'), `ct=${mj.headers.get('content-type')}`)

  // 10. 断开
  const disc = await jpost('/api/disconnect', { forget: true })
  check('disconnect ok', disc.status === 200, JSON.stringify(disc.body || {}))
} catch (err) {
  check('无异常', false, String(err?.stack || err))
} finally {
  await mock.close()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${failed.length === 0 ? '✅ LIVE SMOKE PASS' : '❌ LIVE SMOKE FAIL'}  ${results.length - failed.length}/${results.length}`)
process.exit(failed.length === 0 ? 0 : 1)