// 收编到统一入口网关的测试（第二段：网关可用时的行为）
//
// 和 smoke.test.mjs 分开跑，因为两段要的开关相反：
//   smoke  —— DSH_MYWORKS_GATEWAY=off，验老行为没被破坏
//   本文件 —— 默认值（开），验老地址 301 到 /s/my-works/f/<id>/<file>
//
// 单独跑：node test/gateway.test.mjs

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'my-works-gw-'))
process.env.DSH_HOME = home
delete process.env.DSH_MYWORKS_GATEWAY

const { addWork } = await import('../lib/library.js')
const host = await import('../lib/index.js')
const bridge = await import('../lib/gateway-bridge.js')

let handler = null
const ctx = {
  effect(fn) {
    return fn()
  },
  webServer: {
    register(opts) {
      handler = opts.handler
      return () => {}
    },
  },
  tools: {
    register() {},
  },
}

const works = join(home, 'works')
mkdirSync(works, { recursive: true })
const page = join(works, 'page')
mkdirSync(page, { recursive: true })
writeFileSync(join(page, 'index.html'), '<!doctype html><title>demo</title><h1>demo</h1>')
writeFileSync(join(page, 'style.css'), 'h1{color:red}')

let server
let base
let work

before(async () => {
  host.apply(ctx)
  server = createServer((req, res) => handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  work = await addWork(page, { title: '一页网页', skill: 'guizang-page-skill' })
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  bridge.__reset()
  rmSync(home, { recursive: true, force: true })
})

const readStore = () => JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8'))

test('catalog 带 gatewayUrl，且老 url 形状不变', async () => {
  const catalog = await fetch(`${base}/my-works/api/catalog`).then((r) => r.json())
  assert.equal(catalog.gateway, true)
  const one = catalog.works.find((w) => w.id === work.id)
  assert.ok(one.url.startsWith('/my-works/works/'), '老地址保持不变，免得旧调用方失配')
  assert.equal(one.gatewayUrl, `/s/my-works/f/${work.id}/index.html`)
  assert.ok(!/:\d+\//.test(one.gatewayUrl), '网关地址里不该出现端口')
})

test('作品被登记成网关的一个目录条目', async () => {
  await fetch(`${base}/my-works/api/catalog`)
  const store = readStore()
  const entry = store.entries['my-works']
  assert.ok(entry, '注册表里应该有 my-works 这个命名空间')
  assert.equal(entry.label, '我的作品')
  assert.equal(entry.workspace, 'my-works')
  const item = entry.items[`f/${work.id}`]
  assert.ok(item, '作品应以 f/<id> 登记')
  assert.equal(item.kind, 'dir', '登记的是目录，作品里的相对资源才取得到')
  assert.equal(item.label, '一页网页')
})

test('老作品地址 301 到网关地址', async () => {
  const res = await fetch(`${base}/my-works/works/${work.id}/index.html`, { redirect: 'manual' })
  assert.equal(res.status, 301)
  assert.equal(res.headers.get('location'), `/s/my-works/f/${work.id}/index.html`)
  assert.equal(res.headers.get('cache-control'), 'no-store')
})

test('老地址里的相对资源也跟着 301，不会掉样式', async () => {
  const res = await fetch(`${base}/my-works/works/${work.id}/style.css`, { redirect: 'manual' })
  assert.equal(res.status, 301)
  assert.equal(res.headers.get('location'), `/s/my-works/f/${work.id}/style.css`)
})

test('没登记过的作品 id 仍然 404，不会因为网关而放行', async () => {
  const res = await fetch(`${base}/my-works/works/nope/index.html`, { redirect: 'manual' })
  assert.equal(res.status, 404)
})

test('移出作品时同步注销网关条目', async () => {
  await fetch(`${base}/my-works/api/catalog`)
  const res = await fetch(`${base}/my-works/api/remove`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ id: work.id }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true })
  const store = readStore()
  assert.equal(store.entries['my-works']?.items?.[`f/${work.id}`], undefined, '条目应已删除')
  assert.ok(existsSync(join(home, 'gateway.json')), '注册表文件本身还在（只是少了这个条目）')
})

test('网关库不在时 ensurePublished 返回 false 而不是抛错', async () => {
  bridge.__reset()
  process.env.DSH_MYWORKS_GATEWAY = 'off'
  const ok = await bridge.ensurePublished({ id: 'x', root: works, entry: 'index.html' })
  assert.equal(ok, false)
  assert.equal(bridge.gatewayUrl({ id: 'x', entry: 'index.html' }), '')
  delete process.env.DSH_MYWORKS_GATEWAY
  bridge.__reset()
})
