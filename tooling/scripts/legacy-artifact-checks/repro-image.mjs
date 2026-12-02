/** 复现 ppt_image 的媒体上传：先直连 POST /media，再走 MCP 的 ppt_image。 */
const BASE = process.argv[2] // http://127.0.0.1:PORT/api/desktop/works/ppt-bridge
const MCP = process.argv[3]

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, text: text.slice(0, 300) }
}

console.log('=== 直连 POST /media')
for (const path of ['/media', '/assets']) {
  try {
    const r = await post(BASE + path, { data: PNG.toString('base64'), contentType: 'image/png' })
    console.log(`${path} -> ${r.status} ${r.text}`)
  } catch (e) {
    console.log(`${path} -> 异常 ${e.message}`)
  }
}

console.log('\n=== MCP ppt_image（data URL）')
const call = async (name, args) => {
  const res = await fetch(MCP, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const json = await res.json()
  const out = json.result || json.error || {}
  return (out.content || []).map((p) => p.text || `[${p.type}]`).join('\n') || JSON.stringify(out)
}
console.log(await call('ppt_image', {
  slide: 0,
  width: 120,
  height: 120,
  src: `data:image/png;base64,${PNG.toString('base64')}`,
}))

console.log('\n=== MCP ppt_image（远程 https）')
console.log(await call('ppt_image', {
  slide: 0, width: 200, height: 200,
  src: 'https://www.sz.gov.cn/img/4/4347/4347882/12348967.jpg',
}))
