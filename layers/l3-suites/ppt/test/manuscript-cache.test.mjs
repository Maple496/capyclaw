/**
 * 稿件编译 memo（性能优化）的 parity / 正确性契约测试。
 *
 * 优化把「当前稿件的编译 + 媒体展开结果」按会话缓存，读端（GET /ms）与写端
 * （POST 的 prevDeck 一致性基准）命中复用。缓存绝不能变成第二份真源：
 *   - deck 是 src 的纯函数，src 失配即重编译；
 *   - 交给 store 的 cmds 深克隆（isolateCmds），store 侧元素级改动碰不到缓存；
 *   - expect 只读用于 sameStyle/driftHint。
 * 这里钉死这些不变量，并验证 outline 紧凑序列化（优化 B）语义不变。
 *
 * 与 test/session-isolation.test.mjs 同一装配；createManuscriptRoutes 依赖
 * 构建期管道件（../infra/http、../tools/domains/manuscript-media），用 bench 的
 * resolve-hook 补齐（只补缺失件，业务代码仍走 src）。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

register('../bench/resolve-hook.mjs', import.meta.url)

const { applyOp } = await import('../src/core/ops.js')
const { BASE_PATH, VIEW_OPS } = await import('../src/server/constants.mjs')
const { createJsonPptApp } = await import('../src/server/ppt-shim.mjs')
const { SessionStores, createSessionStoreFacade } = await import('../src/server/store/sessions.mjs')
const { createManuscriptRoutes } = await import('../src/server/routes/manuscript.mjs')
const { createSessionDispatch, runWithSession } = await import('../src/server/session-context.mjs')
const { manuscriptCapability } = await import('../src/mcp/tools/capabilities/manuscript.mjs')

const MOUNT = '/capyclaw/ppt'
const SESSION_PATH = /^\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/
const SID = 'cache-a'
const SID_B = 'cache-b'
const SID_EMPTY = 'cache-empty'

const SRC = [
  '---', 'title: 缓存契约', 'preset: clean', '---',
  '## 封面 {#p1 layout=cover}', 'title: 你好', 'subtitle: 世界', '',
  '## 要点 {#p2 layout=bullets}', 'title: 结论', '- 甲', '- 乙', '',
  '## 对比 {#p3 layout=two}', 'title: 前后', '### 前', '- 慢', '### 后', '- 快', '',
].join('\n')

let home, stores, store, jsonP, server, origin
const msUrl = (sid) => `${origin}${MOUNT}/s/${sid}${BASE_PATH}/ms`

/* agent:false → 每请求新 socket、结束即关，避免 keep-alive 挂住测试进程。 */
function req(method, url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const data = body == null ? null : Buffer.from(JSON.stringify(body))
    const r = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, agent: false,
      headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {},
    }, (res) => {
      let buf = ''
      res.on('data', (c) => { buf += c })
      res.on('end', () => {
        let json = null
        try { json = buf ? JSON.parse(buf) : null } catch { /* 非 JSON 原样 */ }
        resolve({ status: res.statusCode, json, raw: buf })
      })
    })
    r.on('error', reject)
    if (data) r.write(data)
    r.end()
  })
}
const write = (sid, src) => req('POST', msUrl(sid), { src })
const read = (sid) => req('GET', msUrl(sid))
const elementOp = (sid, cmd) => runWithSession(sid, () => store.runBatch({
  cmds: [cmd], title: 'el', apply: (c) => applyOp(jsonP, c), isViewOp: (c) => VIEW_OPS.has(c.op),
}))

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-cache-test-'))
  stores = new SessionStores({ hostDir: home })
  store = createSessionStoreFacade(stores)
  jsonP = createJsonPptApp(store)
  const handlers = [
    createManuscriptRoutes({ store, stores, jsonP, applyOp, hostDir: home, assetStore: null, publicBase: MOUNT + BASE_PATH }),
  ]
  const dispatch = createSessionDispatch(handlers, stores)
  server = http.createServer(async (reqq, res) => {
    const u = new URL(reqq.url || '/', 'http://127.0.0.1')
    if (u.pathname.startsWith(MOUNT + '/')) u.pathname = u.pathname.slice(MOUNT.length) || '/'
    const m = SESSION_PATH.exec(u.pathname)
    if (m) { reqq.sessionId = m[1]; u.sessionId = m[1]; u.pathname = u.pathname.slice(m[0].length) || '/' }
    let handled = false
    try { handled = await dispatch(reqq, res, u) } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(e && e.message || e) })); return
    }
    if (!handled) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"ok":false}') }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  origin = 'http://127.0.0.1:' + server.address().port
})

after(async () => {
  await new Promise((r) => server.close(r))
  stores.dispose()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* 忽略 */ }
})

test('写后 GET inSync:true，且重复 GET 结果稳定（缓存命中不改语义）', async () => {
  const w = await write(SID, SRC)
  assert.equal(w.status, 200)
  assert.equal(w.json.wrote, true)
  const g1 = await read(SID)
  assert.equal(g1.json.inSync, true)
  assert.equal(g1.json.ok, true)
  assert.equal(g1.json.pages, 3)
  const g2 = await read(SID) /* 命中 memo */
  assert.deepEqual(g2.json, g1.json)
  const g3 = await read(SID)
  assert.deepEqual(g3.json, g1.json)
})

test('元素级改动 store deck 后 GET 报 drift（缓存 expect 未被污染）', async () => {
  await write(SID, SRC)
  assert.equal((await read(SID)).json.inSync, true)
  /* set-background 改 store 第 0 页背景；缓存 expect 仍代表稿件 → 必须判不一致。 */
  await elementOp(SID, { op: 'set-background', color: '#123456', indices: [0] })
  const g = await read(SID)
  assert.equal(g.json.inSync, false)
  assert.ok(g.json.drift, '应给出 drift 提示')
  /* 再读一次仍 drift（缓存没被 store 改动反向覆盖） */
  assert.equal((await read(SID)).json.inSync, false)
})

test('重写同一稿件恢复 inSync:true（缓存随 src 失效/回填）', async () => {
  await write(SID, SRC)
  await elementOp(SID, { op: 'set-background', color: '#123456', indices: [0] })
  assert.equal((await read(SID)).json.inSync, false)
  const w = await write(SID, SRC)
  assert.equal(w.json.wrote, true)
  assert.equal((await read(SID)).json.inSync, true)
})

test('块级 edit 循环：wrote/patched 恒真，GET 始终 inSync（prevDeck 命中缓存）', async () => {
  await write(SID, SRC)
  for (let i = 0; i < 5; i++) {
    const text = `title: 前后（第 ${i} 轮）\n### 前\n- 慢\n### 后\n- 快\n`
    const e = await req('POST', msUrl(SID), { ops: [{ op: 'replace', id: 'p3', text }] })
    assert.equal(e.json.wrote, true, `第 ${i} 轮应写成功`)
    assert.equal(e.json.patched, true, `第 ${i} 轮应走小补丁而非整份 load`)
    assert.equal(e.json.inSync, true)
    assert.equal((await read(SID)).json.inSync, true)
  }
})

test('跨会话不串：A 写稿后 B 仍空，A 不受影响', async () => {
  await write(SID, SRC)
  const b = await read(SID_B)
  assert.equal(b.json.empty, true)
  assert.equal(b.json.ok, true)
  assert.equal(b.json.pages, 0)
  assert.equal((await read(SID)).json.inSync, true)
})

test('空稿 GET：empty:true ok:true（旧 deck/无稿兼容）', async () => {
  const g = await read(SID_EMPTY)
  assert.equal(g.json.empty, true)
  assert.equal(g.json.ok, true)
  assert.equal(g.json.pages, 0)
})

test('旧 deck 兼容：无稿件但有 deck 时，edit 拒绝 no-manuscript、write 整份替换', async () => {
  const sid = 'cache-legacy'
  /* 直接塞一份「不是稿件生成的」deck（模拟导入/旧路径）。 */
  await runWithSession(sid, () => store.runBatch({
    cmds: [{ op: 'load', deck: { title: '旧', slides: [{ id: 'x', elements: [] }], theme: null } }],
    title: '旧', apply: (c) => applyOp(jsonP, c), isViewOp: (c) => VIEW_OPS.has(c.op),
  }))
  const e = await req('POST', msUrl(sid), { ops: [{ op: 'replace', id: 'p1', text: 'title: 新' }] })
  assert.equal(e.json.wrote, false)
  assert.equal(e.json.refusal, 'no-manuscript')
  const w = await write(sid, SRC)
  assert.equal(w.json.wrote, true)
  assert.equal((await read(sid)).json.inSync, true)
})

/* ---- 优化 B：outline 紧凑序列化，语义不变 ---- */
const outlineTool = manuscriptCapability.tools.find((t) => t.name === 'ppt_outline')
const cannedReport = {
  ok: true, inSync: true, src: SRC,
  doc: { title: '缓存契约', preset: 'clean' }, pages: 3,
  blocks: [{ id: 'p1', layout: 'cover', title: '封面', chars: { title: 2 } }],
  blockIds: ['p1', 'p2', 'p3'], findings: [], stats: { ms: 0.1, slides: 3 },
}
const stubCtx = { ms: { read: async () => cannedReport } }

test('outline 紧凑序列化：可解析、字段齐全、无缩进空白（字节更小）', async () => {
  const r = await outlineTool.handler({ withSource: true }, stubCtx)
  assert.equal(typeof r.text, 'string')
  assert.equal(r.text.includes('\n  '), false, '不应再有 pretty 缩进')
  const parsed = JSON.parse(r.text)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.inSync, true)
  assert.equal(parsed.pages, 3)
  assert.deepEqual(parsed.blockIds, ['p1', 'p2', 'p3'])
  assert.equal(parsed.source, SRC)
  /* 与 pretty 版本解析后完全等价 */
  assert.deepEqual(parsed, JSON.parse(JSON.stringify({
    ok: cannedReport.ok, inSync: cannedReport.inSync, doc: cannedReport.doc,
    pages: cannedReport.pages, blocks: cannedReport.blocks, blockIds: cannedReport.blockIds,
    findings: cannedReport.findings, stats: cannedReport.stats, source: SRC,
  })))
  assert.ok(r.text.length < JSON.stringify(parsed, null, 2).length, '紧凑应更短')
})

test('outline withSource:false 不带原文', async () => {
  const r = await outlineTool.handler({ withSource: false }, stubCtx)
  const parsed = JSON.parse(r.text)
  assert.equal('source' in parsed, false)
  assert.equal(parsed.pages, 3)
})