import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'my-works-test-'))
process.env.DSH_HOME = home
// 前半段测「没装网关」的老行为：显式关掉，否则 workspace 里装了 gateway 会把
// /my-works/works/... 301 走，本文件的假服务器没有 /s 那条路由。
process.env.DSH_MYWORKS_GATEWAY = 'off'

const { addWork, listWorks, removeWork } = await import('../lib/library.js')
const { addTool, listTool, removeTool } = await import('../lib/tools.js')
const host = await import('../lib/index.js')

let handler = null
const tools = []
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
    register(tool) {
      tools.push(tool)
    },
  },
}

const works = join(home, 'works')
mkdirSync(works, { recursive: true })

function writeHtml(dir, name = 'index.html') {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), '<!doctype html><title>demo</title><h1>demo</h1>')
  writeFileSync(join(dir, 'style.css'), 'h1{color:red}')
}

const page = join(works, 'page')
writeHtml(page)
const cards = join(works, 'cards')
mkdirSync(join(cards, 'output'), { recursive: true })
writeFileSync(join(cards, 'output', 'xhs-01.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
writeFileSync(join(cards, 'output', 'xhs-02.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

let server
let base

before(async () => {
  host.apply(ctx)
  server = createServer((req, res) => handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  rmSync(home, { recursive: true, force: true })
})

test('注册了三个工具', () => {
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['my_works_add', 'my_works_list', 'my_works_remove'],
  )
})

test('登记 HTML 与卡片目录，重复登记只更新', async () => {
  const a = await addTool.execute({ path: page, title: '一页网页', skill: 'guizang-page-skill', column: '每周一页' })
  assert.equal(a.title, '一页网页')
  assert.equal(a.kind, 'html')
  const again = await addTool.execute({ path: page, title: '一页网页', skill: 'guizang-page-skill', column: '每周一页' })
  assert.equal(again.id, a.id, '同一路径重复登记沿用同一个 id')

  const b = await addTool.execute({ path: cards, title: '三张卡片', skill: 'guizang-social-card-skill' })
  assert.equal(b.kind, 'image')
  assert.equal(b.files, 2)

  const list = listWorks()
  assert.equal(list.length, 2)
  assert.ok(list.every((w) => w.missing === false))
  const cardWork = list.find((w) => w.id === b.id)
  assert.equal(cardWork.entry, 'output/xhs-01.png', '小红书首图当封面')
  assert.equal(cardWork.category, 'card')
})

test('页面与 API 可访问', async () => {
  const catalog = await fetch(`${base}/my-works/api/catalog`).then((r) => r.json())
  assert.equal(catalog.works.length, 2)
  assert.equal(catalog.columns.length, 1)
  assert.equal(catalog.columns[0].name, '每周一页')
  const work = catalog.works.find((w) => w.title === '一页网页')
  assert.ok(work.url.startsWith('/my-works/works/'))
  assert.ok(work.path.endsWith('index.html'))

  const html = await fetch(`${base}/my-works/`)
  assert.equal(html.status, 200)
  assert.match(await html.text(), /我的作品/)

  const css = await fetch(`${base}/my-works/style.css`)
  assert.equal(css.status, 200)
  assert.match(css.headers.get('content-type'), /text\/css/)

  const file = await fetch(`${base}${work.url}`)
  assert.equal(file.status, 200)
  assert.match(await file.text(), /demo/)

  // 作品目录里的相对样式也要能取到
  const asset = await fetch(`${base}/my-works/works/${work.id}/style.css`)
  assert.equal(asset.status, 200)
})

test('拒绝目录穿越', async () => {
  const res = await fetch(`${base}/my-works/..%2Fpackage.json`)
  assert.equal(res.status, 404)
  const res2 = await fetch(`${base}/my-works/works/nope/index.html`)
  assert.equal(res2.status, 404)
})

test('没有结尾斜杠时重定向到页面根', async () => {
  const res = await fetch(`${base}/my-works`, { redirect: 'manual' })
  assert.equal(res.status, 301)
  assert.equal(res.headers.get('location'), '/my-works/')
})

test('列表与移出', async () => {
  const listed = await listTool.execute({})
  assert.equal(listed.total, 2)
  const first = listWorks()[0]
  const removed = await removeTool.execute({ id: first.id })
  assert.equal(removed.ok, true)
  assert.equal(removeWork(first.id), false, '已经移出的 id 再删返回 false')
  assert.equal(listWorks().length, 1)
})
