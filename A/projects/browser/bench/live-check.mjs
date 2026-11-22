// 对线上工作台做端到端计时（走 HTTP API，等同于工具层看到的延迟）
const BASE = process.env.WB || 'http://127.0.0.1:12939/capyclaw/browser'

async function call(path, body) {
  const started = performance.now()
  const res = await fetch(BASE + path, body === undefined
    ? { method: 'GET' }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const text = await res.text()
  const ms = performance.now() - started
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { ms, status: res.status, json, text }
}

function row(label, ms, extra = '') {
  console.log(`${label.padEnd(26)} ${ms.toFixed(1).padStart(7)} ms  ${extra}`)
}

const out = []
const record = (label, r, extra = '') => { out.push({ label, ms: +r.ms.toFixed(1) }); row(label, r.ms, extra || (r.status !== 200 ? 'HTTP ' + r.status : '')) }

record('navigate /simple (cold)', await call('/api/navigate', { url: 'http://127.0.0.1:8901/simple' }))
record('snapshot /simple', await call('/api/snapshot'))
record('navigate /simple (warm)', await call('/api/navigate', { url: 'http://127.0.0.1:8901/simple' }))

const snap = await call('/api/snapshot')
const raw = snap.json?.snapshot ?? snap.json
const refs = Array.isArray(raw?.elements) ? raw.elements : []
const btn = refs.find((e) => (e.name || '').includes('Click'))
const count = Array.isArray(refs) ? refs.length : (raw?.elements ?? 'n/a')
record('snapshot /simple again', snap, `elements=${count}${btn ? ` ref=${btn.ref}` : ''}`)

record('tabs new', await call('/api/tabs', { action: 'new', url: 'http://127.0.0.1:8901/list' }))
record('navigate /list', await call('/api/navigate', { url: 'http://127.0.0.1:8901/list' }))
record('snapshot /list 300', await call('/api/snapshot'))
record('navigate /heavy', await call('/api/navigate', { url: 'http://127.0.0.1:8901/heavy' }))
record('snapshot /heavy 900', await call('/api/snapshot'))
record('screenshot', await call('/api/screenshot'))

console.log('\nJSON ' + JSON.stringify(out))
