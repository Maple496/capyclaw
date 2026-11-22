/**
 * 工具侧的会话地址：工具是独立的 HTTP 客户端，会话必须写进 URL 才能跨过进程边界。
 * 这里只测拼地址这一层（不联网），因为它决定「工具改的是谁的稿子」。
 */
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { baseUrl, editorUrl, get, getStatus } from '../src/mcp/bridge-client.mjs'
import { runWithSession } from '../src/server/session-context.mjs'

const SID = 'session-6624299d-89cb-4d9e-9a7c-bd5622eafef6'
const ORIGIN = 'http://127.0.0.1:8050'
const MOUNT = '/capyclaw/ppt'
const BASE = '/api/desktop/works/ppt-bridge'

const setBridge = (value) => {
  process.env.PPT_BRIDGE_URL = value
}

afterEach(() => {
  delete process.env.PPT_BRIDGE_URL
})

test('有调用者会话时，桥地址与编辑器地址都带会话段', () => {
  setBridge(ORIGIN + MOUNT + BASE)
  const url = runWithSession(SID, () => baseUrl())
  const editor = runWithSession(SID, () => editorUrl())
  assert.equal(url, ORIGIN + MOUNT + '/s/' + SID + BASE)
  assert.equal(editor, ORIGIN + MOUNT + '/s/' + SID + '/')
  /* 会话段必须在挂载前缀之后、BASE_PATH 之前：服务端剥掉前缀后正好认出来。 */
  assert.ok(url.indexOf('/s/' + SID) > url.indexOf(MOUNT))
  assert.ok(url.indexOf('/s/' + SID) < url.indexOf(BASE))
})

test('没有会话时地址保持原样（行为不变，回落最近聚焦的窗口）', () => {
  setBridge(ORIGIN + MOUNT + BASE)
  assert.equal(baseUrl(), ORIGIN + MOUNT + BASE)
  assert.equal(editorUrl(), ORIGIN + MOUNT + '/')
})

test('会话 id 会被转义，不认的基址形态不硬拼', () => {
  setBridge(ORIGIN + MOUNT + BASE)
  const url = runWithSession('session-有中文', () => baseUrl())
  assert.ok(url.includes('/s/' + encodeURIComponent('session-有中文')))

  setBridge('http://127.0.0.1:9000/custom/bridge')
  const custom = runWithSession(SID, () => baseUrl())
  assert.equal(custom, 'http://127.0.0.1:9000/custom/bridge')
})

/* ── HTTP 层：降级开关的触发条件与自愈（2026-11-17 跨会话串写事故的回归） ──
 * 事故根因：旧代码把「任何带会话段 URL 的 404」都当成「宿主不认会话段」，永久
 * 关闭全进程会话寻址。一次普通的资源 404（如恢复不存在的 checkpoint）之后，所有
 * 工具回落「最近聚焦的窗口」，会话 A 的写入落到会话 B。下面两条铁律各测一条。 */

const SESSION_PATH = /^\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/

/* 仿 service-host 的本地桥：剥挂载前缀，acceptScoped 时再剥会话段。
 * acceptScoped=false 模拟旧基建——不剥会话段，带会话段的请求一律 404。 */
const startBridge = async (t, { acceptScoped = true, checkpointExists = false } = {}) => {
  const requests = []
  const state = { acceptScoped }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    let pathname = u.pathname
    if (pathname.startsWith(MOUNT + '/')) pathname = pathname.slice(MOUNT.length) || '/'
    const m = SESSION_PATH.exec(pathname)
    let sid = ''
    if (m && state.acceptScoped) { sid = m[1]; pathname = pathname.slice(m[0].length) || '/' }
    requests.push({ sid, scoped: !!m, pathname })
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
    if (pathname === BASE + '/status') return send(200, { ok: true, applied_seq: 0 })
    if (pathname === BASE) return send(200, { deck: { slides: [] }, seq: 0 })
    if (pathname === BASE + '/task/checkpoint') return checkpointExists ? send(200, { ok: true }) : send(404, { ok: false, error: 'checkpoint not found' })
    return send(404, { ok: false, error: 'not found', path: pathname })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { origin, requests, state }
}

test('资源级 404（checkpoint 不存在）不触发全局降级，会话寻址保持', async (t) => {
  const { origin, requests } = await startBridge(t, { acceptScoped: true, checkpointExists: false })
  setBridge(origin + MOUNT + BASE)
  await runWithSession(SID, async () => {
    await assert.rejects(get('/task/checkpoint?name=nope'), /404/)
    /* 业务 404 之后地址仍带会话段——开关没被资源错误触发。 */
    assert.equal(baseUrl(), origin + MOUNT + '/s/' + SID + BASE)
    const st = await getStatus()
    assert.equal(st.ok, true)
    assert.equal(baseUrl(), origin + MOUNT + '/s/' + SID + BASE)
  })
  const statusReq = requests.find((r) => r.pathname === BASE + '/status')
  assert.equal(statusReq.sid, SID, '后续 status 仍带调用者会话段（没回落最近聚焦窗口）')
})

test('旧基建：只有必存在端点 404 才降级，冷却后自动重试会话段并自愈', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { origin, requests, state } = await startBridge(t, { acceptScoped: false })
  setBridge(origin + MOUNT + BASE)
  /* 旧宿主不认会话段：status 带会话段 404 → 降级、重试不带会话段成功。 */
  await runWithSession(SID, async () => {
    const st = await getStatus()
    assert.equal(st.ok, true)
    assert.equal(baseUrl(), origin + MOUNT + BASE, '降级后地址不带会话段')
  })
  /* 宿主升级认会话段了；冷却期过后自动带会话段重试，2xx 立即清除降级记录。 */
  state.acceptScoped = true
  t.mock.timers.tick(31000)
  await runWithSession(SID, async () => {
    const st = await getStatus()
    assert.equal(st.ok, true)
    assert.equal(baseUrl(), origin + MOUNT + '/s/' + SID + BASE, '自愈后地址重新带会话段')
  })
  const scopedStatus = requests.filter((r) => r.pathname === BASE + '/status' && r.scoped)
  assert.ok(scopedStatus.length >= 1, '自愈后至少一次带会话段的 status 成功')
  assert.equal(scopedStatus[scopedStatus.length - 1].sid, SID)
})
