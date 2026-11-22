// 收编到统一入口网关的行为测试。
// 单独跑：node test/gateway.test.mjs
//
// 和 my-works 的 gateway.test.mjs 同构：验证「老地址 301 到网关」「catalog 带
// gatewayUrl」「移出时注销条目」「网关不在时降级不报错」四件事。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'guizang-gw-'))
process.env.DSH_HOME = home
delete process.env.DSH_GUIZANG_GATEWAY

const { addWork } = await import('../lib/library.js')
const host = await import('../lib/index.js')
const bridge = await import('../lib/gateway-bridge.js')

let handler = null
const ctx = {
  effect(fn) {
    return fn()
  },
  skills: { registerProvider() {} },
  webServer: {
    register(opts) {
      handler = opts.handler
      return () => {}
    },
  },
  tools: { register() {} },
}

const works = join(home, 'works')
mkdirSync(works, { recursive: true })
const page = join(works, 'page')
mkdirSync(page, { recursive: true })
writeFileSync(join(page, 'index.html'), '<!doctype html><title>demo</title><h1>demo</h1>')

let server
let base
let work

before(async () => {
  host.apply(ctx)
  server = createServer((req, res) => handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  work = await addWork(page, { skill: 'guizang-page-skill', title: '一页网页' })
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  bridge.__reset()
  rmSync(home, { recursive: true, force: true })
})

const readStore = () => JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8'))

test('catalog 带 gatewayUrl，老 url 形状不变', async () => {
  const catalog = await fetch(`${base}/guizang-design/api/catalog`).then((r) => r.json())
  assert.equal(catalog.gateway, true)
  const one = catalog.works.find((w) => w.id === work.id)
  assert.ok(one.url.startsWith('/guizang-design/works/'))
  assert.equal(one.gatewayUrl, `/s/guizang-design/f/${work.id}/${work.entry}`)
  assert.ok(!/:\d+\//.test(one.gatewayUrl), '网关地址里不该出现端口')
})

test('作品被登记成「guizang-design」命名空间下的目录条目', async () => {
  await fetch(`${base}/guizang-design/api/catalog`)
  const entry = readStore().entries['guizang-design']
  assert.ok(entry)
  assert.equal(entry.workspace, 'guizang-design')
  const item = entry.items[`f/${work.id}`]
  assert.equal(item.kind, 'dir')
  assert.equal(item.label, '一页网页')
})

test('老作品地址 301 到网关地址', async () => {
  const res = await fetch(`${base}/guizang-design/works/${work.id}/index.html`, { redirect: 'manual' })
  assert.equal(res.status, 301)
  assert.equal(res.headers.get('location'), `/s/guizang-design/f/${work.id}/index.html`)
})

test('没登记过的作品 id 仍然 404', async () => {
  const res = await fetch(`${base}/guizang-design/works/nope/index.html`, { redirect: 'manual' })
  assert.equal(res.status, 404)
})

test('移出作品时同步注销网关条目', async () => {
  await fetch(`${base}/guizang-design/api/catalog`)
  const res = await fetch(`${base}/guizang-design/api/works/remove`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ id: work.id }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true })
  assert.equal(readStore().entries['guizang-design']?.items?.[`f/${work.id}`], undefined)
})

test('网关库不在时降级为 false，不抛错', async () => {
  bridge.__reset()
  process.env.DSH_GUIZANG_GATEWAY = 'off'
  assert.equal(await bridge.ensurePublished({ id: 'x', root: works, entry: 'index.html' }), false)
  assert.equal(bridge.gatewayUrl({ id: 'x', entry: 'index.html' }), '')
  delete process.env.DSH_GUIZANG_GATEWAY
  bridge.__reset()
})
