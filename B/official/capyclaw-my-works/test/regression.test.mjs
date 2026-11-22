// 回归测试：覆盖本轮修复的三个 host 侧 bug
//   1. readJson 超限永挂（请求悬挂 + socket 泄漏）→ 现在毫秒级收尾且服务器仍健康
//   2. my_works_remove 工具删登记却不注销网关条目（删除不真删）→ 现在同步 unpublish
//   3. readLibrary 损坏静默清空 → 下次 addWork 覆盖抹掉旧登记 → 现在先备份 .corrupt
//
// 单独跑：node --test test/regression.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'my-works-reg-'))
process.env.DSH_HOME = home
delete process.env.DSH_MYWORKS_GATEWAY // 开网关，验真注销

const { addWork, listWorks } = await import('../lib/library.js')
const { removeTool } = await import('../lib/tools.js')
const host = await import('../lib/index.js')
const bridge = await import('../lib/gateway-bridge.js')

let handler = null
const ctx = {
  effect(fn) { return fn() },
  webServer: { register(opts) { handler = opts.handler; return () => {} } },
  tools: { register() {} },
}

const works = join(home, 'works')
const page = join(works, 'page')
mkdirSync(page, { recursive: true })
writeFileSync(join(page, 'index.html'), '<!doctype html><title>reg</title><h1>reg</h1>')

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
  bridge.__reset()
  rmSync(home, { recursive: true, force: true })
})

const readStore = () => JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8'))

test('readJson 超限不悬挂：毫秒级收尾，且服务器随后仍健康', async () => {
  const big = JSON.stringify({ id: 'x'.repeat(20000) }) // > 16KB 上限
  const t0 = Date.now()
  let outcome
  try {
    const res = await fetch(`${base}/my-works/api/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: big,
      signal: AbortSignal.timeout(4000),
    })
    outcome = { status: res.status }
  } catch (e) {
    outcome = { err: e }
  }
  const dt = Date.now() - t0
  // 修复前：req.destroy() 不带 error → end/error 都不触发 → Promise 永挂 → 挂到 4s 超时。
  assert.ok(dt < 3500, `超限请求应毫秒级收尾而非永挂（实际 ${dt}ms）`)
  if (outcome.err) {
    // 修复后服务端主动切断连接（超限的标准行为）；绝不能是客户端超时。
    assert.notEqual(outcome.err.name, 'TimeoutError', '挂到 AbortSignal 超时 = readJson 永挂回归')
  } else {
    assert.ok([413, 400].includes(outcome.status), `期望 413/400，实际 ${outcome.status}`)
  }
  // 关键： socket 已释放，服务器没有被悬挂请求拖死。
  const h = await fetch(`${base}/my-works/api/health`, { signal: AbortSignal.timeout(3000) })
  assert.equal(h.status, 200)
})

test('my_works_remove 工具同步注销网关条目（删除真删）', async () => {
  const work = await addWork(page, { title: '工具删除回归' })
  const published = await bridge.ensurePublished(work)
  assert.equal(published, true, '前置：作品应已登记进网关')
  assert.ok(readStore().entries['my-works'].items[`f/${work.id}`], '前置：网关条目存在')

  const out = await removeTool.execute({ id: work.id })
  assert.deepEqual(out, { ok: true })
  assert.equal(
    readStore().entries['my-works']?.items?.[`f/${work.id}`],
    undefined,
    '工具删除后网关条目应已注销（修复前会残留可访问）',
  )
  // 再删一次返回 false（登记已真删）
  assert.deepEqual(await removeTool.execute({ id: work.id }), { ok: false })
})

test('readLibrary 损坏时备份 .corrupt，而不是静默清空待覆盖', () => {
  const saved = process.env.DSH_HOME
  const h2 = mkdtempSync(join(tmpdir(), 'my-works-corrupt-'))
  process.env.DSH_HOME = h2
  try {
    const dir = join(h2, 'my-works')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'library.json')
    const corrupt = '{"works": [broken'
    writeFileSync(file, corrupt)
    assert.deepEqual(listWorks(), [], '损坏时返回空库')
    assert.ok(existsSync(`${file}.corrupt`), '损坏文件应被备份成 .corrupt')
    assert.equal(readFileSync(`${file}.corrupt`, 'utf8'), corrupt, '备份内容应是原始损坏数据')
    assert.ok(!existsSync(file), '原损坏文件应已移走，避免下次 addWork 覆盖丢数据')
    // schema 不符（works 非数组）也走备份分支，至少安全返回空库
    writeFileSync(file, JSON.stringify({ works: 'nope' }))
    assert.deepEqual(listWorks(), [])
  } finally {
    process.env.DSH_HOME = saved
    rmSync(h2, { recursive: true, force: true })
  }
})