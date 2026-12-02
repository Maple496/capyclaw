/**
 * 会话段：`<挂载前缀>/s/<会话id>/…`
 *
 * 「每个会话一个地址」是基建的默认行为，不是每个工作台自己拼 query：
 * dispatch 在剥掉挂载前缀之后，再剥一层可选的 `/s/<会话id>`，把 sid 挂到
 * `u.sessionId` / `req.sessionId`，工作台自己的路由看到的路径与不带会话时一致。
 * 这样页面里的相对资源（./app.js）和相对 API（api/...）一行都不用改。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createServiceApp } from '../src/index.mjs'

/** dispatch 只碰 writeHead/end，用最小响应对象即可，不必真起端口。 */
function fakeRes() {
  const out = { status: 0, headers: {}, body: '' }
  const res = {
    out,
    destroyed: false,
    writableEnded: false,
    writeHead(code, headers) { out.status = code; out.headers = headers || {}; return res },
    setHeader(name, value) { out.headers[name] = value },
    end(chunk) { out.body = chunk ? String(chunk) : ''; res.writableEnded = true; return res },
    destroy() { res.destroyed = true },
  }
  return res
}

function makeApp() {
  const app = createServiceApp({ id: 'demo-workbench', title: 'Demo', version: '1.0.0' })
  app.get('/page', (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ session: req.sessionId || '' }))
  })
  return app
}

async function dispatch(app, url, stripPrefix = '/capyclaw/demo', method = 'GET') {
  const res = fakeRes()
  const req = { url, method, headers: {}, socket: {} }
  await app.dispatch(req, res, stripPrefix)
  return res.out
}

test('不带会话段：路径原样交给路由', async () => {
  const app = makeApp()
  const out = await dispatch(app, '/capyclaw/demo/page')
  assert.equal(out.status, 200)
  assert.equal(out.body, '{"session":""}')
})

test('带会话段：会话被剥掉，sid 交给路由', async () => {
  const app = makeApp()
  const out = await dispatch(app, '/capyclaw/demo/s/session-abc123/page')
  assert.equal(out.status, 200)
  assert.equal(out.body, '{"session":"session-abc123"}', 'sid 挂在 req.sessionId 上')
})

test('会话段落在根上：/s/<sid>/ 等效于挂载根', async () => {
  const app = makeApp()
  const seen = []
  app.use((req, res, u) => { seen.push(u.pathname); return false })
  await dispatch(app, '/capyclaw/demo/s/session-abc123/')
  assert.deepEqual(seen, ['/'], '剥完前缀与会话段之后就是 /')
})

test('没有挂载前缀时（standalone）也认会话段', async () => {
  const app = makeApp()
  const out = await dispatch(app, '/s/session-abc123/page', '')
  assert.equal(out.body, '{"session":"session-abc123"}')
})

test('少尾斜杠：301 补上，否则相对地址会解析成 /s/<文件名>', async () => {
  const app = makeApp()
  const out = await dispatch(app, '/capyclaw/demo/s/session-abc123?tab=1')
  assert.equal(out.status, 301)
  assert.equal(out.headers.location, '/capyclaw/demo/s/session-abc123/?tab=1', 'query 要跟着走')
})

test('不带尾斜杠但还有后续路径：不重定向，正常剥段', async () => {
  const app = makeApp()
  const out = await dispatch(app, '/capyclaw/demo/s/session-abc123/page')
  assert.equal(out.status, 200)
})

test('路径里的普通 s 段不是会话：不剥', async () => {
  const app = makeApp()
  const seen = []
  app.use((req, res, u) => { seen.push(u.pathname); return false })
  await dispatch(app, '/capyclaw/demo/status')
  await dispatch(app, '/capyclaw/demo/s')
  await dispatch(app, '/capyclaw/demo/session-abc/page')
  assert.deepEqual(seen, ['/status', '/s', '/session-abc/page'])
})

test('会话 id 只放行安全字符：/s/../x 不算会话段', async () => {
  const app = makeApp()
  const seen = []
  app.use((req, res, u) => { seen.push(u.pathname); return false })
  await dispatch(app, '/capyclaw/demo/s/a%2Fb/page')
  assert.deepEqual(seen, ['/s/a%2Fb/page'], '编码过的斜杠不能被当成路径分隔符')
})
