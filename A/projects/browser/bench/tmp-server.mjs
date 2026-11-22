// 临时验证站：给线上工作台做端到端计时用（跑完可删）
import http from 'node:http'

const list = Array.from({ length: 300 }, (_, i) => `<li><button aria-label="item ${i}">item ${i}</button></li>`).join('')
const heavy = Array.from({ length: 900 }, (_, i) => `<li><a href="#a${i}" data-testid="link-${i}">link ${i}</a><button>btn ${i}</button></li>`).join('')

const pages = {
  '/simple': `<!doctype html><html><head><title>simple</title></head><body><h1>Simple</h1><p>hello</p><a href="#x">x</a><button id="btn">Click</button><input id="name"></body></html>`,
  '/list': `<!doctype html><html><head><title>list</title></head><body><h1>List</h1><ul>${list}</ul></body></html>`,
  '/heavy': `<!doctype html><html><head><title>heavy</title></head><body><h1>Heavy</h1><ul>${heavy}</ul></body></html>`,
}

export function start(port = 8901) {
  const server = http.createServer((req, res) => {
    const body = pages[req.url.split('?')[0]] || pages['/simple']
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(body)
  })
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)))
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  await start(Number(process.argv[2] || 8901))
  console.log('serving on http://127.0.0.1:' + (process.argv[2] || 8901))
}
