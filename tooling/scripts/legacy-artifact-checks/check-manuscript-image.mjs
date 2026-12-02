/**
 * 真实场景：用户让「加几张图装饰」——用稿件写法加图，验证
 *   ppt_write 落地为 @media/<sha>、deck 存 <base>/media/<sha>、写后 inSync、审计 pass。
 * 用到的正是之前 Node TLS 拒绝的那台站点的图（走 curl 兜底）。
 */
const MCP = process.argv[2]
const call = async (name, args) => {
  const res = await fetch(MCP, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const json = await res.json()
  const out = json.result || json.error || {}
  const text = (out.content || []).filter((p) => p.type === 'text').map((p) => p.text).join('\n')
  try { return JSON.parse(text) } catch { return { text } }
}

const outline = await call('ppt_outline', { withSource: true })
const base = String(outline.source || '')
const lines = base.split('\n')
/* 在封面块里插入图片行（cover 有图位） */
const withImage = lines.map((line) => (line.startsWith('## ') && line.includes('layout=cover')
  ? line
  : line)).join('\n')
const marker = '## 45年长成的深圳'
const idx = withImage.indexOf(marker)
const src = withImage.slice(0, idx)
  + '## 45年长成的深圳 {#p1 layout=cover}\n'
  + 'kicker: 城市概览 · 2026\n'
  + 'subtitle: 从边陲农业县到全球创新之城：3.87万亿GDP、1825万人\n'
  + '![深圳地标夜景](https://www.sz.gov.cn/img/4/4347/4347882/12348967.jpg)\n'
  + withImage.slice(idx + marker.length).replace(/^[^\n]*\n/, '').split('\n').slice(0, 0).join('')
  + ''

/* 上面拼得太绕，直接构造一份最小稿件：封面(带图) + 要点 */
const SRC = `---
title: 插图验证
preset: clean
background: "#000000"
---
## 45年长成的深圳 {#p1 layout=cover}
kicker: 城市概览 · 2026
subtitle: 从边陲农业县到全球创新之城
![深圳地标夜景](https://www.sz.gov.cn/img/4/4347/4347882/12348967.jpg)

## 要点 {#p2 layout=bullets}
title: 验证点
- 稿件里只写图片引用 | 字节进媒体仓
- deck 存 <base>/media/<sha> | 不存 base64
`
const write = await call('ppt_write', { src: SRC })
console.log('ppt_write:', JSON.stringify({
  ok: write.ok, pages: write.pages, images: write.images, findings: (write.findings || []).map((f) => f.kind),
}))

const after = await call('ppt_outline', { withSource: false })
console.log('inSync:', after.inSync, 'drift:', JSON.stringify(after.drift || null))

const deck = await call('ppt_get_deck', { detailed: true })
const text = String(deck.text || '')
const imgLine = text.split('\n').find((l) => /图片/.test(l)) || '(无图片)'
console.log('deck 图片行:', imgLine.trim())
console.log('deck 里出现 @media:', text.includes('@media'), '| 出现 media/ sha 路径:', /\/media\/[a-f0-9]{8,}/.test(text))

const audit = await call('ppt_audit', {})
console.log('audit:', audit.pass, audit.score, 'issues', (audit.issues || []).map((i) => i.code))
