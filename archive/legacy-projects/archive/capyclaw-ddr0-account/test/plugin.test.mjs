/*
 * @capyclaw/ddr0-account 宿主半最小回归（node --test，无需真实 ddr0/网络）。
 * 用法：node --test test/plugin.test.mjs
 * 直接 import index.js（依赖经根 node_modules 解析）；stub globalThis.fetch + mock ctx。
 * 覆盖：watch 在 dispose 后无需 signal abort 即终止、getProfile in-flight 随 dispose abort、
 *       dispose 后登录 POST→410 且不落盘、登录失败消息（死三元已删）、UTF-8 跨块用户名完整、
 *       signOut 清文件、unauthorized(id:null) 清状态+发事件、dispose 幂等。
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const INDEX_LOCAL = join(HERE, '..', 'index.js')
const INDEX = existsSync(INDEX_LOCAL) ? INDEX_LOCAL : join(HERE, '..', 'src', 'index.js')
const plugin = await import(pathToFileURL(INDEX).href)
const STATE_REL = join('plugin-data', 'ddr0-account', 'state.json')

function freshProfile() {
  const dir = mkdtempSync(join(tmpdir(), 'ddr0-test-'))
  process.env.DSH_PROFILE_DIR = dir
  process.env.DDR0_ACCOUNT_ORIGIN = 'https://mock.example'
  return dir
}
function statePath(dir) { return join(dir, STATE_REL) }
function writeAccount(dir, over = {}) {
  const account = Object.assign({
    session: 'tok', userId: '1', username: 'u', nickname: '', email: '', avatarUrl: null, savedAt: 1,
  }, over)
  const p = statePath(dir)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, JSON.stringify({ account }, null, 2))
  return account
}
function readState(dir) {
  const p = statePath(dir)
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null
}
function jsonResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) }
}
/** 可解的 ALTCHA 挑战：number=0，challenge=sha256(salt+'0')。 */
function solvableChallenge(salt = 's') {
  return { challenge: createHash('sha256').update(`${salt}0`).digest('hex'), salt, maxnumber: 10, signature: 'sig' }
}
function makeCtx() {
  const effects = []
  const emitted = []
  let registered = null
  let provided = null
  const ctx = {
    webServer: {
      register: (spec) => { registered = spec; return () => { registered = null } },
      getOrigin: () => 'http://127.0.0.1:9136',
    },
    effect: (fn, label) => { effects.push({ label, cleanup: fn() }) },
    provide: (key, svc) => { provided = { key, svc }; return () => { provided = null } },
    emit: (name, ...args) => { emitted.push({ name, args }) },
  }
  return {
    ctx, effects, emitted,
    get handler() { return registered && registered.handler },
    get service() { return provided && provided.svc },
    dispose: () => { for (let i = effects.length - 1; i >= 0; i -= 1) effects[i].cleanup() },
  }
}
function makeRes() {
  return {
    status: null, body: null, ended: false,
    writeHead(status) { this.status = status },
    end(body) { this.body = body; this.ended = true },
  }
}
function postReq(url, chunks) {
  return {
    method: 'POST', url,
    async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
  }
}
const realFetch = globalThis.fetch

test('ddr0Login：HTTP 500 无 detail ⇒ 消息恰为「登录失败（HTTP 500）」（死三元已删）', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/captcha-challenge')) return jsonResponse(200, solvableChallenge())
    return jsonResponse(500, {})
  }
  try {
    await assert.rejects(() => plugin.ddr0Login('https://mock.example', 'u', 'p'),
      (e) => e.message === '登录失败（HTTP 500）')
  } finally { globalThis.fetch = realFetch }
})

test('ddr0Login：429 ⇒ 频繁提示', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/captcha-challenge')) return jsonResponse(200, solvableChallenge())
    return jsonResponse(429, {})
  }
  try {
    await assert.rejects(() => plugin.ddr0Login('https://mock.example', 'u', 'p'),
      (e) => e.message === '登录尝试过于频繁，请稍后再试')
  } finally { globalThis.fetch = realFetch }
})

test('watch：dispose 后无需消费方 abort 即终止（泊起的生成器被唤醒）', async () => {
  const dir = freshProfile()
  const m = makeCtx()
  plugin.apply(m.ctx, {})
  const ac = new AbortController()
  const svc = m.service   // dispose 会 unprovide，先捕获引用（模拟消费方缓存的服务句柄）
  const it = svc.watch(ac.signal)
  const first = await it.next()
  assert.strictEqual(first.done, false)
  assert.strictEqual(first.value.status, 'signed-out')
  // 生成器此刻泊在 wake Promise；不 abort 消费方 signal，直接 dispose。
  m.dispose()
  const end = await it.next()
  assert.strictEqual(end.done, true, 'dispose 应唤醒泊起的 watch 并终止')
  assert.strictEqual(ac.signal.aborted, false, '不应依赖消费方 abort')
  // dispose 后再开 watch 立即终止
  const it2 = svc.watch(new AbortController().signal)
  assert.strictEqual((await it2.next()).done, true)
  rmSync(dir, { recursive: true, force: true })
})

test('getProfile：in-flight fetch 随 dispose abort，返回 failed', async () => {
  const dir = freshProfile()
  writeAccount(dir)
  const captured = {}
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    captured.signal = init.signal
    init.signal.addEventListener('abort', () => reject(new Error('aborted')))
  })
  try {
    const m = makeCtx()
    plugin.apply(m.ctx, {})
    const pending = m.service.getProfile()
    await new Promise((r) => setImmediate(r))   // 让 fetch 挂起
    assert.ok(captured.signal, 'fetch 已发起')
    m.dispose()
    assert.strictEqual(captured.signal.aborted, true, 'dispose 应 abort 生命周期 signal')
    const result = await pending
    assert.deepStrictEqual(result, { status: 'failed' })
  } finally {
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dispose 后登录 POST ⇒ 410，不发起 fetch、不落盘', async () => {
  const dir = freshProfile()
  let fetched = false
  globalThis.fetch = async () => { fetched = true; return jsonResponse(200, {}) }
  try {
    const m = makeCtx()
    plugin.apply(m.ctx, {})
    const view = await m.service.startSignIn()
    const id = view.attempt.id
    const handler = m.handler   // dispose 会 unreg，先捕获（模拟卸载瞬间仍在处理的请求）
    m.dispose()
    const res = makeRes()
    const body = Buffer.from(`attempt=${id}&username=u&password=pw`, 'utf8')
    await handler(postReq('/ddr0-account/login', [body]), res)
    assert.strictEqual(res.status, 410)
    assert.strictEqual(fetched, false, '卸载后不应再发请求')
    const st = readState(dir)
    assert.ok(st === null || st.account === null || st.account === undefined, '不得落盘凭据')
  } finally {
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('登录 POST：UTF-8 用户名跨块拼接完整（按字节收集再解码）', async () => {
  const dir = freshProfile()
  const captured = {}
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith('/captcha-challenge')) return jsonResponse(200, solvableChallenge())
    if (u.endsWith('/login')) { captured.loginBody = init.body; return jsonResponse(200, { session_token: 'tok' }) }
    if (u.endsWith('/me')) return jsonResponse(200, { id: 7, username: '张三', points: 12345 })
    return jsonResponse(200, {})
  }
  try {
    const m = makeCtx()
    plugin.apply(m.ctx, {})
    const id = (await m.service.startSignIn()).attempt.id
    // 原始 UTF-8 表单（非 percent-encoded），在「张」的首字节后切开，模拟跨块多字节。
    const full = Buffer.from(`attempt=${id}&username=张三&password=pw`, 'utf8')
    const k = full.indexOf(Buffer.from('张', 'utf8')) + 1
    const res = makeRes()
    await m.handler(postReq('/ddr0-account/login', [full.subarray(0, k), full.subarray(k)]), res)
    assert.strictEqual(res.status, 200)
    assert.strictEqual(JSON.parse(captured.loginBody).username, '张三', '发往 ddr0 的用户名须完整')
    assert.strictEqual(readState(dir).account.username, '张三')
    assert.strictEqual(readState(dir).account.userId, '7')
    m.dispose()
  } finally {
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('signOut：清空状态文件并远端注销', async () => {
  const dir = freshProfile()
  writeAccount(dir)
  let logoutCalled = false
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/logout')) { logoutCalled = true; return jsonResponse(200, {}) }
    return jsonResponse(200, {})
  }
  try {
    const m = makeCtx()
    plugin.apply(m.ctx, {})
    const view = await m.service.signOut()
    assert.strictEqual(view.status, 'signed-out')
    assert.strictEqual(readState(dir).account, null)
    await new Promise((r) => setImmediate(r))
    assert.strictEqual(logoutCalled, true)
    m.dispose()
  } finally {
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unauthorized：/me 返回 id:null ⇒ 清状态 + 发 session-expired 事件', async () => {
  const dir = freshProfile()
  writeAccount(dir)
  globalThis.fetch = async () => jsonResponse(200, { id: null })
  try {
    const m = makeCtx()
    plugin.apply(m.ctx, {})
    const result = await m.service.getProfile()
    assert.strictEqual(result, null)
    assert.strictEqual(readState(dir).account, null)
    assert.ok(m.emitted.some((e) => e.name === 'deepseek-account/session-expired'))
    m.dispose()
  } finally {
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dispose 幂等：重复调用不抛、不重复 unprovide', async () => {
  const dir = freshProfile()
  const m = makeCtx()
  plugin.apply(m.ctx, {})
  m.dispose()
  m.dispose()
  assert.strictEqual(m.service, null)
  rmSync(dir, { recursive: true, force: true })
})

test('startSignIn：复用活跃 attempt（幂等），getState 形状正确', async () => {
  const dir = freshProfile()
  const m = makeCtx()
  plugin.apply(m.ctx, {})
  const a = await m.service.startSignIn()
  const b = await m.service.startSignIn()
  assert.strictEqual(a.attempt.id, b.attempt.id)
  assert.strictEqual(a.status, 'signed-out')
  assert.ok(a.links.usageUrl.endsWith('/usage'))
  assert.ok(a.links.topUpUrl.endsWith('/top_up'))
  m.dispose()
  rmSync(dir, { recursive: true, force: true })
})
