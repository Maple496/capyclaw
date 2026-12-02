/** 用「当前稿件」重编译一次现有 deck：验证 inSync 会恢复、图片引用保留为媒体引用。 */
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

const before = await call('ppt_outline', { withSource: true })
console.log('写稿前：inSync', before.inSync, 'drift', JSON.stringify(before.drift || null))
const src = before.source
console.log('稿件长度', src.length)

const write = await call('ppt_write', { src })
console.log('ppt_write：ok', write.ok, 'pages', write.pages, 'findings', JSON.stringify((write.findings || []).map((f) => f.kind)))

const after = await call('ppt_outline', { withSource: false })
console.log('写稿后：inSync', after.inSync, 'drift', JSON.stringify(after.drift || null))

const deck = await call('ppt_get_deck', { detailed: false })
const text = String(deck.text || '')
const imgCount = (text.match(/图片/g) || []).length
console.log('deck 里的图片行数', imgCount)
console.log('第一页片段：')
console.log(text.split('\n').slice(0, 10).join('\n'))
