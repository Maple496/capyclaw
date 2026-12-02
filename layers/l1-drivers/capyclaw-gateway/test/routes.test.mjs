/**
 * 网关的 HTTP 契约测试。
 *
 * 做法与 `layers/l4-shell/capyclaw-portal-hud/test/routes.test.mjs` 一致：
 * 把 `DSH_HOME` 指到临时目录 → 起一个真 `http.createServer` 按前缀分发到
 * `handleRead` / `handleControl` → 用 `fetch` 打真实端口。
 *
 * 不 mock 文件系统：注册表读写、realpath 校验、目录索引都是被测行为的一部分。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-test-'))
process.env.DSH_HOME = HOME
process.env.DSH_GATEWAY_TOKEN = 'test-token-1234567890'
process.env.DSH_SERVICES_STORE = path.join(HOME, 'services.json')

const {
  BASE, CONTROL, describeSession, handleControl, handleRead, listEntries, publishStaticItem, publishUpstreamItem, deleteEntry,
} = await import('../lib/index.mjs')
const { clearServiceCache } = await import('../lib/upstream.mjs')
const { readStore, storePath } = await import('../lib/store.mjs')

const TOKEN = process.env.DSH_GATEWAY_TOKEN
const SID = 'session-0000-test'

/** 起一个把两个 handler 拼起来的真服务（网关在 DSH 里就是这样挂在宿主上的）。 */
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
  if (pathname === CONTROL || pathname.startsWith(`${CONTROL}/`)) {
    return void handleControl(req, res, { token: TOKEN }).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(error?.message || error) }))
    })
  }
  if (pathname === BASE || pathname.startsWith(`${BASE}/`)) return handleRead(req, res)
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: false, error: 'not found' }))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const ORIGIN = `http://127.0.0.1:${server.address().port}`
test.after(() => {
  server.close()
  fs.rmSync(HOME, { recursive: true, force: true })
})

const artifact = path.join(HOME, 'report.html')
fs.writeFileSync(artifact, '<!doctype html><title>t</title><h1>报告</h1>', 'utf8')
const outDir = path.join(HOME, 'deck')
fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true })
fs.writeFileSync(path.join(outDir, 'index.html'), '<!doctype html><title>deck</title>', 'utf8')
fs.writeFileSync(path.join(outDir, 'assets', 'app.css'), 'body{color:red}', 'utf8')

function control(method, urlPath, body, { token = TOKEN } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers['x-gateway-token'] = token
  return fetch(`${ORIGIN}${CONTROL}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
}

test('health 免鉴权，其它控制面端点必须带 token', async () => {
  const health = await fetch(`${ORIGIN}${CONTROL}/health`)
  assert.equal(health.status, 200)
  const payload = await health.json()
  assert.equal(payload.service, 'gateway')
  assert.equal(payload.base, BASE)

  const denied = await control('GET', '/list', undefined, { token: '' })
  assert.equal(denied.status, 401)

  const wrong = await control('GET', '/list', undefined, { token: 'nope' })
  assert.equal(wrong.status, 401)

  const ok = await control('GET', '/list')
  assert.equal(ok.status, 200)
})

test('发布单文件产物：201 首建、200 覆盖，读回来字节一致', async () => {
  const first = await control('PUT', `/s/${SID}/f/report.html`, { path: artifact, label: '报告' })
  assert.equal(first.status, 201)
  const created = await first.json()
  assert.equal(created.ok, true)
  assert.equal(created.url, `${BASE}/${SID}/f/report.html`)

  const again = await control('PUT', `/s/${SID}/f/report.html`, { path: artifact })
  assert.equal(again.status, 200)
  assert.equal((await again.json()).created, false)

  const got = await fetch(`${ORIGIN}${created.url}`)
  assert.equal(got.status, 200)
  assert.match(got.headers.get('content-type') || '', /^text\/html/)
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(await got.text(), fs.readFileSync(artifact, 'utf8'))

  const head = await fetch(`${ORIGIN}${created.url}`, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(fs.statSync(artifact).size))
})

test('会话地址少尾斜杠时 301 补上（document.baseURI 事故的修复）', async () => {
  const res = await fetch(`${ORIGIN}${BASE}/${SID}`, { redirect: 'manual' })
  assert.equal(res.status, 301)
  assert.equal(res.headers.get('location'), `${BASE}/${SID}/`)

  const withSlash = await fetch(`${ORIGIN}${BASE}/${SID}/`)
  assert.equal(withSlash.status, 200)
  assert.match(await withSlash.text(), /report\.html/)

  const bare = await fetch(`${ORIGIN}${BASE}`, { redirect: 'manual' })
  assert.equal(bare.status, 301)
  assert.equal(bare.headers.get('location'), `${BASE}/`)
})

test('未知会话与未发布条目都是 404，且是给人看的页面', async () => {
  const unknown = await fetch(`${ORIGIN}${BASE}/session-nope/f/x.html`)
  assert.equal(unknown.status, 404)
  assert.match(await unknown.text(), /没有对应的产物/)

  const missing = await fetch(`${ORIGIN}${BASE}/${SID}/f/nothing.html`)
  assert.equal(missing.status, 404)
})

test('目录型产物：缺省 index.html，子资源可读，越界被拒', async () => {
  const res = await control('PUT', `/s/${SID}/f/deck`, { dirPath: outDir })
  assert.equal(res.status, 201)
  const { url } = await res.json()
  assert.equal(url, `${BASE}/${SID}/f/deck/`)

  const index = await fetch(`${ORIGIN}${url}`)
  assert.equal(index.status, 200)
  assert.match(await index.text(), /deck/)

  const css = await fetch(`${ORIGIN}${BASE}/${SID}/f/deck/assets/app.css`)
  assert.equal(css.status, 200)
  assert.match(css.headers.get('content-type') || '', /^text\/css/)
  assert.equal(await css.text(), 'body{color:red}')

  const escape = await fetch(`${ORIGIN}${BASE}/${SID}/f/deck/../../secret.txt`, { redirect: 'manual' })
  assert.ok(escape.status === 400 || escape.status === 403 || escape.status === 404, `实际 ${escape.status}`)

  const dot = await fetch(`${ORIGIN}${BASE}/${SID}/f/deck/.env`)
  assert.ok(dot.status === 400 || dot.status === 404, `实际 ${dot.status}`)
})

test('app 条目只认服务 id：服务没在跑就 503，绝不接受 URL 里的目标地址', async () => {
  fs.writeFileSync(process.env.DSH_SERVICES_STORE, JSON.stringify({
    version: 1,
    services: {
      'demo-workbench': { state: 'stopped', url: 'http://127.0.0.1:39999', healthPath: '/healthz' },
    },
  }), 'utf8')
  clearServiceCache()

  const res = await control('PUT', `/s/${SID}/app/preview`, { serviceId: 'demo-workbench' })
  assert.equal(res.status, 201)
  const { url } = await res.json()
  assert.equal(url, `${BASE}/${SID}/app/preview`)

  const down = await fetch(`${ORIGIN}${url}`)
  assert.equal(down.status, 503)

  const injectUrl = await control('PUT', `/s/${SID}/app/evil`, { url: 'http://10.0.0.1:8080' })
  assert.equal(injectUrl.status, 400)
})

test('app 条目在服务 running 时被反代，且 cookie/redirect 被收窄到挂载前缀', async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return void res.end('{"ok":true}')
    }
    if (req.url === '/') {
      res.writeHead(302, { location: '/home' })
      return void res.end()
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'set-cookie': 'sid=abc; Path=/; HttpOnly',
    })
    res.end(`<h1>upstream ${req.url} prefix=${req.headers['x-forwarded-prefix'] || ''}</h1>`)
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const port = upstream.address().port

  fs.writeFileSync(process.env.DSH_SERVICES_STORE, JSON.stringify({
    version: 1,
    services: {
      'live-workbench': { state: 'running', url: `http://127.0.0.1:${port}`, healthPath: '/healthz' },
    },
  }), 'utf8')
  clearServiceCache()

  assert.equal((await control('PUT', `/s/${SID}/app/live`, { serviceId: 'live-workbench' })).status, 201)

  const page = await fetch(`${ORIGIN}${BASE}/${SID}/app/live/detail`, { redirect: 'manual' })
  assert.equal(page.status, 200)
  assert.match(await page.text(), new RegExp(`prefix=${BASE}/${SID}/app/live`))
  const cookie = page.headers.get('set-cookie') || ''
  assert.match(cookie, new RegExp(`Path=${BASE}/${SID}/app/live`, 'i'))

  const redirect = await fetch(`${ORIGIN}${BASE}/${SID}/app/live/`, { redirect: 'manual' })
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.get('location'), `${BASE}/${SID}/app/live/home`)

  upstream.close()
})

test('DELETE 撤掉条目后地址变 404；整个会话也能一次清掉', async () => {
  assert.equal((await control('DELETE', `/s/${SID}/f/report.html`)).status, 200)
  assert.equal((await fetch(`${ORIGIN}${BASE}/${SID}/f/report.html`)).status, 404)
  assert.equal((await control('DELETE', `/s/${SID}/f/report.html`)).status, 404)

  assert.equal((await control('DELETE', `/s/${SID}`)).status, 200)
  assert.equal((await fetch(`${ORIGIN}${BASE}/${SID}/`)).status, 404)
})

test('名字与路径的非法形状一律 400，不会被静默改写', async () => {
  for (const bad of ['..', 'a/../../b', '.hidden', 'a//b', '']) {
    const res = await control('PUT', `/s/${SID}/f/${encodeURIComponent(bad)}`, { path: artifact })
    assert.ok(res.status >= 400, `名字 ${JSON.stringify(bad)} 应被拒，实际 ${res.status}`)
  }
  const relative = await control('PUT', `/s/${SID}/f/rel.html`, { path: 'report.html' })
  assert.equal(relative.status, 400)
  const neither = await control('PUT', `/s/${SID}/f/none.html`, {})
  assert.equal(neither.status, 400)
  const badSid = await control('PUT', '/s/..%2Fetc/f/x.html', { path: artifact })
  assert.ok(badSid.status >= 400, `实际 ${badSid.status}`)
})

test('控制面之外的方法一律 405，产物只读', async () => {
  await control('PUT', `/s/${SID}/f/readonly.html`, { path: artifact })
  const res = await fetch(`${ORIGIN}${BASE}/${SID}/f/readonly.html`, { method: 'POST', body: 'x' })
  assert.equal(res.status, 405)
  assert.equal(res.headers.get('allow'), 'GET, HEAD')
})

test('工具面与控制面共用同一份注册表（listEntries / publish 原语）', () => {
  const sid = 'session-tool-test'
  const published = publishStaticItem({ sid, name: 'tool-report.html', absPath: artifact })
  assert.equal(published.url, `${BASE}/${sid}/f/tool-report.html`)
  const upstreamItem = publishUpstreamItem({ sid, name: 'preview', serviceId: 'demo-workbench' })
  assert.equal(upstreamItem.url, `${BASE}/${sid}/app/preview`)

  const listed = listEntries().filter((item) => item.sid === sid)
  assert.equal(listed.length, 2)

  assert.equal(deleteEntry(sid, 'f/tool-report.html'), true)
  assert.equal(deleteEntry(sid, 'f/tool-report.html'), false)
  deleteEntry(sid, 'app/preview')
})

test('注册表落盘是原子写且能被重新读回', () => {
  const store = readStore()
  assert.equal(store.version, 1)
  assert.ok(fs.existsSync(storePath()))
  const raw = JSON.parse(fs.readFileSync(storePath(), 'utf8'))
  assert.equal(typeof raw.entries, 'object')
})

/* ── 每个会话一个界面：状态落在会话 id 上，重启不丢 ────────────────── */

const PERSIST_SID = 'session-persist-test'

test('会话状态可以记、可以读，页面会把它显示出来', async () => {
  const recorded = await control('PUT', `/s/${PERSIST_SID}/state`, {
    label: '改 PPT 的第三页',
    workspace: 'C:/work/demo',
    state: { deck: 'layers/l3-suites/ppt/out/deck.md', page: 3, todo: ['配图', '讲稿'] },
  })
  assert.equal(recorded.status, 200)
  const payload = await recorded.json()
  assert.equal(payload.session.state.page, 3)
  assert.equal(payload.session.workspace, 'C:/work/demo')
  assert.equal(payload.session.url, `${BASE}/${PERSIST_SID}/`)

  const read = await control('GET', `/s/${PERSIST_SID}`)
  assert.equal(read.status, 200)
  const session = (await read.json()).session
  assert.deepEqual(session.state.todo, ['配图', '讲稿'])
  assert.deepEqual(session.items, [])

  const page = await fetch(`${ORIGIN}${BASE}/${PERSIST_SID}/`)
  assert.equal(page.status, 200, '只有状态、没有产物的会话也应该有自己的页面')
  const html = await page.text()
  assert.match(html, /会话状态/)
  assert.match(html, /配图/)
  assert.match(html, /C:\/work\/demo/)
  assert.match(html, new RegExp(`${BASE}/${PERSIST_SID}/`), '页面上要给出这个会话的完整地址')
})

test('状态是浅合并，值给 null 表示擦掉这个键', async () => {
  await control('PUT', `/s/${PERSIST_SID}/state`, { state: { page: 4, note: '换了一种版式' } })
  let session = (await (await control('GET', `/s/${PERSIST_SID}`)).json()).session
  assert.equal(session.state.page, 4)
  assert.equal(session.state.note, '换了一种版式')
  assert.equal(session.state.deck, 'layers/l3-suites/ppt/out/deck.md', '没提到的键要留着')

  await control('PUT', `/s/${PERSIST_SID}/state`, { state: { note: null } })
  session = (await (await control('GET', `/s/${PERSIST_SID}`)).json()).session
  assert.equal('note' in session.state, false)
  assert.equal(session.state.page, 4)
})

test('状态写坏了要 400，不能把注册表塞成任意形状', async () => {
  assert.equal((await control('PUT', `/s/${PERSIST_SID}/state`, { state: [] })).status, 400)
  assert.equal((await control('PUT', `/s/${PERSIST_SID}/state`, { state: 'x' })).status, 400)
  assert.equal((await control('PUT', `/s/${PERSIST_SID}/state`, { state: { 'bad key': 1 } })).status, 400)
  assert.equal((await control('PUT', `/s/${PERSIST_SID}/state`, {})).status, 400)
  assert.equal((await control('PUT', `/s/${PERSIST_SID}/state`, undefined)).status, 400)
  assert.equal((await control('POST', `/s/${PERSIST_SID}/state`, { label: 'ok' })).status, 200, 'POST 与 PUT 等价')
  assert.equal((await control('GET', `/s/${PERSIST_SID}/state`)).status, 405)
})

test('关掉再打开：另一进程重新读盘，状态与产物都还在', async () => {
  publishStaticItem({ sid: PERSIST_SID, name: 'report.html', absPath: artifact })

  /* 模拟「进程重启」：把同一份 DSH_HOME 交给一个全新进程，让它重新读注册表。 */
  const { execFileSync } = await import('node:child_process')
  const probe = path.join(HOME, 'probe.mjs')
  fs.writeFileSync(probe, `
    const { describeSession } = await import(${JSON.stringify(new URL('../lib/index.mjs', import.meta.url).href)})
    const session = describeSession(${JSON.stringify(PERSIST_SID)})
    process.stdout.write(JSON.stringify(session))
  `, 'utf8')
  const out = execFileSync(process.execPath, [probe], {
    env: { ...process.env, DSH_HOME: HOME },
    encoding: 'utf8',
  })
  const session = JSON.parse(out)
  assert.equal(session.state.page, 4, '重启后状态还在')
  assert.equal(session.state.deck, 'layers/l3-suites/ppt/out/deck.md')
  assert.deepEqual(session.items.map((item) => item.key), ['f/report.html'], '重启后产物也还在')
})

test('条目被清光但有状态时，这个会话不算结束（下次打开还要看）', async () => {
  const sid = 'session-state-only'
  await control('PUT', `/s/${sid}/state`, { state: { deck: '只做了稿子' } })
  const res = await control('PUT', `/s/${sid}/f/one.html`, { path: artifact })
  assert.equal(res.status, 201)
  assert.equal((await control('DELETE', `/s/${sid}/f/one.html`)).status, 200)
  assert.equal((await fetch(`${ORIGIN}${BASE}/${sid}/`)).status, 200, '状态还在，页面就不能消失')
  assert.equal((await control('DELETE', `/s/${sid}`)).status, 200)
  assert.equal((await fetch(`${ORIGIN}${BASE}/${sid}/`)).status, 404)
})

test('会话 id 绑定的地址不随端口变：页面上的地址是相对会话 id 的', async () => {
  const session = describeSession(PERSIST_SID)
  assert.equal(session.url, `${BASE}/${PERSIST_SID}/`)
  assert.doesNotMatch(session.url, /:\d+/, '地址里不许出现端口')
  for (const item of session.items) assert.doesNotMatch(item.url, /:\d+/)
})

test('统一入口页把所有会话都列出来（只有状态、没产物的也在），最近改过的排前面', async () => {
  const older = 'session-root-older'
  const newer = 'session-root-newer'
  await control('PUT', `/s/${older}/state`, { state: { step: '旧' } })
  await control('PUT', `/s/${newer}/state`, { label: '新的这次', state: { step: '新', page: 2 } })

  const page = await fetch(`${ORIGIN}${BASE}/`)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, new RegExp(newer), '只有状态没产物的会话也要出现在入口页')
  assert.match(html, /2 项状态/, '要能看出这个会话记了状态')
  assert.ok(
    html.indexOf(newer) < html.indexOf(older),
    '最近更新过的会话排在前面（关掉再打开先看到上次那个）',
  )
  assert.doesNotMatch(html, /:\d+\/s\//, '入口页的链接里不许出现端口')
})
