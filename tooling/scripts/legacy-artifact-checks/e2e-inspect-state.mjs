/** 查一下 E2E 中途那份 deck 的审计明细 / 底色 / 文字色，判断 audit 失败是脚本副作用还是真问题。 */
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

const audit = await call('ppt_audit', {})
console.log('audit score', audit.score, 'pass', audit.pass)
for (const i of audit.issues || []) console.log(` [${i.severity}] p${i.page} ${i.code}: ${i.message}`.slice(0, 150))

const deck = await call('ppt_get_deck', { detailed: true })
console.log('\n--- deck 摘要（前 25 行） ---')
console.log(String(deck.text || '').split('\n').slice(0, 25).join('\n'))
