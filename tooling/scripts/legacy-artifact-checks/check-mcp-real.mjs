/**
 * 通过运行中的 relay 的 MCP 端点验证三件事：
 *   1. ppt_inspect 能给出这一页的确定性数字；
 *   2. ppt_screenshot（编辑器不在线 → auto 走离线）真的能出图；
 *   3. ppt_export_pptx 能导出（pptxgenjs 空壳修复后的回归）。
 */
import { writeFileSync } from 'node:fs'

const base = process.argv[2]
if (!base) throw new Error('用法：node check-mcp-real.mjs <http://127.0.0.1:PORT/mcp>')

async function call(name, args) {
  const t0 = Date.now()
  const res = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const json = await res.json()
  const out = json.result || json.error || {}
  const parts = out.content || []
  return {
    ms: Date.now() - t0,
    text: parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n'),
    image: parts.find((p) => p.type === 'image') || null,
  }
}

const inspect = await call('ppt_inspect', { slide: 2 })
console.log(`=== ppt_inspect {slide:2} -> ${inspect.ms}ms (${inspect.text.length} 字符)`)
console.log(inspect.text)

const shot = await call('ppt_screenshot', { slide: 2 })
console.log(`\n=== ppt_screenshot {slide:2} -> ${shot.ms}ms`)
console.log(shot.text)
if (shot.image) {
  const buf = Buffer.from(shot.image.data, 'base64')
  const file = `${process.env.TEMP}\\ppt-shot-page2.png`
  writeFileSync(file, buf)
  console.log(`image: ${shot.image.mimeType}, ${Math.round(buf.length / 1024)}KB -> ${file}`)
}

const exp = await call('ppt_export_pptx', { file_name: 'verify-export', path: process.env.TEMP })
console.log(`\n=== ppt_export_pptx -> ${exp.ms}ms`)
console.log(exp.text.slice(0, 600))
