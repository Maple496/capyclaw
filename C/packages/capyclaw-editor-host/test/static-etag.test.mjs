/** 编辑器宿主静态面的 ETag / gzip 冒烟测试。
 *
 * 用 node:http 而不是 fetch：undici 会自动解压 gzip 并把 content-encoding 留着，
 * 拿它断言"压缩生效"会得到假的原文长度。
 */
import http from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createEditorHost } from '../src/index.mjs'

const dir = mkdtempSync(path.join(tmpdir(), 'editor-host-smoke-'))
const BIG = 'const x = 1;\n'.repeat(4000)
writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>t</title>', 'utf8')
writeFileSync(path.join(dir, 'app.js'), BIG, 'utf8')

const host = createEditorHost({ id: 'smoke', dir, files: { '/': 'index.html', '/app.js': 'app.js' } })
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (await host.staticRoutes(req, res, url)) return
  res.writeHead(404).end()
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

function get(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

const results = []
const check = (name, ok, detail) => results.push({ name, ok, detail })

try {
  const first = await get('/app.js', { 'accept-encoding': 'gzip' })
  check('gzip 生效', first.headers['content-encoding'] === 'gzip', first.headers['content-encoding'])
  check('带 ETag', Boolean(first.headers.etag), first.headers.etag)
  check('体积明显变小', first.body.length < BIG.length / 3, `${first.body.length} vs ${BIG.length}`)
  check('content-length 与 body 一致', Number(first.headers['content-length']) === first.body.length)

  const second = await get('/app.js', { 'if-none-match': first.headers.etag })
  check('命中 ETag 回 304', second.status === 304, `status ${second.status}`)

  const plain = await get('/app.js', { 'accept-encoding': 'identity' })
  check('不要求压缩时回原文', plain.headers['content-encoding'] === undefined && plain.body.length === BIG.length, `${plain.body.length}`)

  const stale = await get('/app.js', { 'if-none-match': 'W/"0-0"' })
  check('不相关 ETag 仍 200', stale.status === 200, `status ${stale.status}`)

  const missing = await get('/nope.js')
  check('未登记文件 404', missing.status === 404, `status ${missing.status}`)
} finally {
  server.closeAllConnections?.()
  server.close()
}

/* 挂载前缀下的目录式入口：不带尾斜杠必须 301，否则页面里的 ./app-v*.js
 * 会按 /capyclaw/ 解析成 /capyclaw/app-v*.js → 404 → 白页。 */
const mounted = createEditorHost({ id: 'smoke', dir, basePath: '/capyclaw/smoke', files: { '/': 'index.html', '/app.js': 'app.js' } })
const server2 = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (await mounted.staticRoutes(req, res, url)) return
  res.writeHead(404).end()
})
await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve))
const port2 = server2.address().port

function get2(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: port2, path: pathname }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

try {
  const bare = await get2('/capyclaw/smoke')
  check('无尾斜杠 301', bare.status === 301, `status ${bare.status}`)
  check('301 指向带斜杠地址', bare.headers.location === '/capyclaw/smoke/', bare.headers.location)
  const bareQuery = await get2('/capyclaw/smoke?x=1')
  check('301 保留查询串', bareQuery.headers.location === '/capyclaw/smoke/?x=1', bareQuery.headers.location)
  const slashed = await get2('/capyclaw/smoke/')
  check('带斜杠正常出 index', slashed.status === 200 && String(slashed.body).includes('<title>t</title>'), `status ${slashed.status}`)
  const asset = await get2('/capyclaw/smoke/app.js')
  check('前缀下静态资源可读', asset.status === 200, `status ${asset.status}`)
  const outside = await get2('/capyclaw/app.js')
  check('前缀外不接管', outside.status === 404, `status ${outside.status}`)
} finally {
  server2.closeAllConnections?.()
  server2.close()
  rmSync(dir, { recursive: true, force: true })
}

for (const one of results) console.log(`${one.ok ? 'ok  ' : 'FAIL'}  ${one.name}  ${one.detail ?? ''}`)
const failed = results.filter((one) => !one.ok)
console.log(`\n${results.length - failed.length}/${results.length} pass`)
if (failed.length) process.exit(1)
