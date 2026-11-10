/**
 * HTTP 往返实测：不需要浏览器，直接量"改稿 → 编译 → HTML"这条链的真实延迟。
 *   node demo/http-bench.mjs [端口] [稿件]
 */
import fs from 'node:fs'

const port = process.argv[2] || 39400
const file = process.argv[3] || new URL('./deck.ms.md', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const base = `http://127.0.0.1:${port}`
const src = fs.readFileSync(file, 'utf8')

const post = async (body) => {
  const t0 = performance.now()
  const res = await fetch(`${base}/api/compile`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ src: body }),
  })
  const json = await res.json()
  return { json, ms: performance.now() - t0 }
}

const first = await post(src)
if (!first.json.ok) {
  console.log('编译未通过：')
  for (const f of first.json.findings) console.log(`  ${f.level} ${f.where} ${f.message}`)
  process.exit(1)
}

const times = []
for (let i = 0; i < 25; i++) times.push((await post(src)).ms)
times.sort((a, b) => a - b)
const pick = (q) => times[Math.min(times.length - 1, Math.floor(q * times.length))]

// 单块修改：只改一页的标题，量改动字节与往返
const from = '## 掉在哪：三个断点 {#p5 layout=bullets}'
const to = '## 掉在哪：四个断点 {#p5 layout=bullets}'
const edited = src.replace(from, to)
const single = await post(edited)

console.log(`整稿 ${Buffer.byteLength(src)}B → ${first.json.stats.slides} 页，编译 ${first.json.stats.ms.toFixed(2)}ms`)
console.log(`往返 n=25  min ${times[0].toFixed(1)}ms · p50 ${pick(0.5).toFixed(1)}ms · p95 ${pick(0.95).toFixed(1)}ms`)
console.log(`改一块（标题差 1 字）→ 重发 ${Buffer.byteLength(edited)}B，往返 ${single.ms.toFixed(1)}ms，编译 ${single.json.stats.ms.toFixed(2)}ms`)
console.log(`产物 HTML ${first.json.slidesHtml.length}B；问题 ${first.json.findings.length} 条`)
