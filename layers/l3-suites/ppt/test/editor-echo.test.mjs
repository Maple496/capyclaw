/**
 * C 回声抑制回归（ppt adapter）：
 * 服务端来源的 load 触发的 PptApp 'change' 是回声，不该再镜像回服务端（绕过 op/journal
 * 的私设写路径）；但真实用户编辑必须照常镜像——抑制绝不能误吞编辑（数据丢失）。
 *
 * 覆盖三种 change 发射时机（bundle 内时机不可靠，机制必须与时机无关）：
 *   sync  —— load 期间同步发射（echoBracket 括号旗标挡下）
 *   async —— load 完成后异步发射（lastLoadedSnapshot 内容相等挡下）
 *   none  —— load 不发射 change（快照不能变成「 sticky 抑制」吞掉随后的真实编辑）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

/* session.js 顶层用 document.baseURI 算 API_BASE；node 里先 shim 再动态 import。 */
globalThis.document = { baseURI: 'http://127.0.0.1/capyclaw/ppt/s/session-echo/' }
const { createEditorSession } = await import('../src/editor/session.js')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const DEBOUNCE_WAIT = 950 /* > 客户端 stateDebounceMs=800 */

function makePptApp(emitOnLoad) {
  const handlers = new Set()
  let deck = { slides: [] }
  const app = {
    isMounted: () => true,
    async load(doc) {
      deck = JSON.parse(JSON.stringify(doc))
      if (emitOnLoad === 'sync') app.emit()
    },
    dump: () => JSON.parse(JSON.stringify(deck)),
    on: (ev, h) => { if (ev === 'change') handlers.add(h) },
    off: (ev, h) => { handlers.delete(h) },
    emit: () => { for (const h of [...handlers]) h() },
    setDeck: (d) => { deck = JSON.parse(JSON.stringify(d)) },
  }
  return app
}

function makeSession(P, stateCalls, serverDeck) {
  const api = async (path, init) => {
    if (path === '') return { deck: serverDeck, seq: 1 }
    if (path === '/state') { stateCalls.push(JSON.parse(init.body)); return { ok: true, state_seq: 1 } }
    return {}
  }
  const session = createEditorSession({
    api,
    applyOp: async () => {},
    opsContext: {},
    ui: { badge: () => {}, note: () => {} },
    renderSheet: async () => '',
    clientId: 'wb_echo',
    sessionId: 'session-echo',
    getPptApp: () => P,
    apiBase: '/capyclaw/ppt/s/session-echo/api/desktop/works/ppt-bridge',
  })
  session.state.active = true /* pushState 要求 active；不起 activate 的 pump/心跳副作用 */
  session.watch()
  return session
}

const SERVER_DECK = { slides: [{ id: 's1', background: { type: 'solid', color: '#111111' } }] }
const EDITED_DECK = { slides: [{ id: 's1', background: { type: 'solid', color: '#222222' } }] }

for (const timing of ['sync', 'async', 'none']) {
  test(`C 回声抑制（change ${timing} 发射）：服务端 load 回声不镜像，真实编辑照常镜像`, async () => {
    const P = makePptApp(timing)
    const stateCalls = []
    const session = makeSession(P, stateCalls, SERVER_DECK)

    await session.restore() /* 服务端 load（origin:server）→ 设快照/括号 */
    if (timing === 'async') P.emit() /* load 完成后才发射的异步回声 */
    P.emit() /* 再来一次内容未变的 change，仍是回声 */
    await sleep(DEBOUNCE_WAIT)
    assert.equal(stateCalls.length, 0, `服务端 load 的回声（${timing}）不该镜像回服务端`)

    /* 真实用户编辑：内容变化 → 必须放行镜像，绝不被抑制吞掉。 */
    P.setDeck(EDITED_DECK)
    P.emit()
    await sleep(DEBOUNCE_WAIT)
    assert.equal(stateCalls.length, 1, `真实编辑（${timing}）必须镜像回服务端`)
    assert.equal(stateCalls[0].deck.slides[0].background.color, '#222222')

    /* 编辑后再一次内容未变的 change：快照已清空，不应再误判（且无新镜像）。 */
    P.emit()
    await sleep(DEBOUNCE_WAIT)
    assert.equal(stateCalls.length, 2, '编辑后的重复 change 仍按真实变更处理（快照已清，不再抑制）')
  })
}

test('C：load 抛异常也清括号旗标，不会 sticky 抑制后续真实编辑', async () => {
  const P = makePptApp('none')
  const stateCalls = []
  const session = makeSession(P, stateCalls, SERVER_DECK)
  const origLoad = P.load
  P.load = async () => { throw new Error('装载失败') }
  await session.restore().catch(() => {}) /* restore 内部 catch，不抛 */
  P.load = origLoad
  /* 括号旗标必须在 finally 清掉：随后的真实编辑照常镜像。 */
  P.setDeck(EDITED_DECK)
  P.emit()
  await sleep(DEBOUNCE_WAIT)
  assert.equal(stateCalls.length, 1, 'load 失败后真实编辑不被 sticky 抑制')
})