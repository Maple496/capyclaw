/**
 * 影子显示器管理器单元测试（fake browser，不拉真实 Chromium）。
 * 覆盖：fail-safe 降级、礼貌让位、崩溃重建、并发闸、卡死自愈、dispose 回收。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createShadowManager, resolveChromiumExecutable } from '../src/editor/shadow.mjs'

/** 造一个假 chromium：记录每次 launch，page/browser 可手动触发 close/disconnected。 */
function fakeChromium() {
  const launched = []
  const chromium = {
    async launch(opts) {
      const pageHandlers = {}
      const browserHandlers = {}
      const page = {
        gotoCalls: [],
        closed: false,
        async goto(url, o) { this.gotoCalls.push({ url, o }) },
        on(ev, fn) { (pageHandlers[ev] ||= []).push(fn) },
        async close() { this.closed = true },
        emit(ev) { for (const fn of pageHandlers[ev] || []) fn() },
      }
      const browser = {
        opts,
        page,
        closed: false,
        async newPage() { return page },
        on(ev, fn) { (browserHandlers[ev] ||= []).push(fn) },
        async close() { this.closed = true },
        emit(ev) { for (const fn of browserHandlers[ev] || []) fn() },
      }
      launched.push(browser)
      return browser
    },
  }
  return { chromium, launched }
}

function makeManager(overrides = {}) {
  const { chromium, launched } = fakeChromium()
  const logs = []
  const mgr = createShadowManager({
    log: (m) => logs.push(m),
    importPlaywright: async () => ({ chromium }),
    resolveExecutable: () => '/fake/chrome-headless-shell',
    ...overrides,
  })
  return { mgr, launched, logs }
}

const RENDER = { hasContent: true, ownerLive: false, ownerShadow: false }

test('有稿件且无真实窗口 → 拉起影子，URL 带 ?shadow=1', async () => {
  const { mgr, launched } = makeManager()
  await mgr.reconcile('s1', 'http://x/editor/', RENDER)
  assert.equal(launched.length, 1)
  assert.equal(launched[0].page.gotoCalls[0].url, 'http://x/editor/?shadow=1')
  assert.equal(launched[0].opts.headless, true)
  assert.equal(launched[0].opts.executablePath, '/fake/chrome-headless-shell')
  const s = mgr.state()
  assert.equal(s.disabled, false)
  assert.deepEqual(s.sessions.map((x) => x.sid), ['s1'])
})

test('URL 已带 query → 用 & 追加 shadow=1', async () => {
  const { mgr, launched } = makeManager()
  await mgr.reconcile('s1', 'http://x/editor/?a=1', RENDER)
  assert.equal(launched[0].page.gotoCalls[0].url, 'http://x/editor/?a=1&shadow=1')
})

test('真实窗口在场（ownerLive && !ownerShadow）→ 影子让位关停', async () => {
  const { mgr, launched } = makeManager()
  await mgr.reconcile('s1', 'http://x/', RENDER)
  assert.equal(launched.length, 1)
  await mgr.reconcile('s1', 'http://x/', { hasContent: true, ownerLive: true, ownerShadow: false })
  assert.equal(launched[0].closed, true)
  assert.deepEqual(mgr.state().sessions, [])
})

test('无稿件 → 不启动；已有影子则关停', async () => {
  const { mgr, launched } = makeManager()
  await mgr.reconcile('s1', 'http://x/', { hasContent: false, ownerLive: false, ownerShadow: false })
  assert.equal(launched.length, 0)
  await mgr.reconcile('s1', 'http://x/', RENDER)
  assert.equal(launched.length, 1)
  await mgr.reconcile('s1', 'http://x/', { hasContent: false, ownerLive: false, ownerShadow: false })
  assert.equal(launched[0].closed, true)
})

test('影子已在渲染 → 重复 reconcile 不重复拉起', async () => {
  const { mgr, launched } = makeManager()
  await mgr.reconcile('s1', 'http://x/', RENDER)
  await mgr.reconcile('s1', 'http://x/', { ...RENDER, ownerShadow: true })
  await mgr.reconcile('s1', 'http://x/', { ...RENDER, ownerShadow: true })
  assert.equal(launched.length, 1)
})

test('页面崩溃（close 事件）→ 下一轮 reconcile 重建', async () => {
  const { mgr, launched } = makeManager()
  await mgr.reconcile('s1', 'http://x/', RENDER)
  launched[0].page.emit('close')
  await mgr.reconcile('s1', 'http://x/', RENDER)
  assert.equal(launched.length, 2)
})

test('browser disconnected → 重建', async () => {
  const { mgr, launched } = makeManager()
  await mgr.reconcile('s1', 'http://x/', RENDER)
  launched[0].emit('disconnected')
  await mgr.reconcile('s1', 'http://x/', RENDER)
  assert.equal(launched.length, 2)
})

test('并发闸：maxConcurrent=1 时第二个会话被跳过', async () => {
  const { mgr, launched } = makeManager({ maxConcurrent: 1 })
  await mgr.reconcile('s1', 'http://x/', RENDER)
  await mgr.reconcile('s2', 'http://x/', RENDER)
  assert.equal(launched.length, 1)
  assert.deepEqual(mgr.state().sessions.map((x) => x.sid), ['s1'])
})

test('fail-safe：playwright 解析失败 → 永久禁用，reconcile 变 no-op', async () => {
  const logs = []
  const mgr = createShadowManager({
    log: (m) => logs.push(m),
    importPlaywright: async () => { throw new Error('Cannot find module playwright-core') },
    resolveExecutable: () => '/fake/chrome',
  })
  await mgr.reconcile('s1', 'http://x/', RENDER)
  await mgr.reconcile('s1', 'http://x/', RENDER)
  assert.equal(mgr.state().disabled, true)
  assert.deepEqual(mgr.state().sessions, [])
  assert.equal(logs.filter((m) => m.includes('禁用')).length, 1)
})

test('fail-safe：找不到 Chromium 可执行文件 → 禁用', async () => {
  const { chromium, launched } = fakeChromium()
  const mgr = createShadowManager({
    importPlaywright: async () => ({ chromium }),
    resolveExecutable: () => null,
  })
  await mgr.reconcile('s1', 'http://x/', RENDER)
  assert.equal(mgr.state().disabled, true)
  assert.equal(launched.length, 0)
})

test('卡死自愈：影子页活着但长时间未认领租约 → 超宽限重建', async () => {
  const { mgr, launched } = makeManager()
  await mgr.reconcile('s1', 'http://x/', RENDER)
  assert.equal(launched.length, 1)
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 60000 /* 超过 45s 宽限 */
    await mgr.reconcile('s1', 'http://x/', RENDER) /* 仍无人认领 */
    assert.equal(launched.length, 2)
    assert.equal(launched[0].closed, true)
  } finally {
    Date.now = realNow
  }
})

test('健康影子（已认领）即使很久也不被误重建', async () => {
  const { mgr, launched } = makeManager()
  await mgr.reconcile('s1', 'http://x/', RENDER)
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 60000
    await mgr.reconcile('s1', 'http://x/', { ...RENDER, ownerShadow: true })
    assert.equal(launched.length, 1)
  } finally {
    Date.now = realNow
  }
})

test('dispose → 关停所有 browser，之后 reconcile 无效', async () => {
  const { mgr, launched } = makeManager()
  await mgr.reconcile('s1', 'http://x/', RENDER)
  await mgr.reconcile('s2', 'http://x/', RENDER)
  await mgr.dispose()
  assert.equal(launched[0].closed, true)
  assert.equal(launched[1].closed, true)
  assert.equal(mgr.state().disposed, true)
  await mgr.reconcile('s3', 'http://x/', RENDER)
  assert.equal(launched.length, 2)
})

test('resolveChromiumExecutable：显式 env 优先', () => {
  const exe = resolveChromiumExecutable({ SHADOW_CHROMIUM_PATH: process.execPath })
  assert.equal(exe, process.execPath) /* 用真实存在的 node 二进制冒充 */
})

test('resolveChromiumExecutable：无任何来源 → null（不抛）', () => {
  const exe = resolveChromiumExecutable({
    SHADOW_CHROMIUM_PATH: '',
    PLAYWRIGHT_BROWSERS_PATH: '/nonexistent-root-xyz',
    LOCALAPPDATA: '/nonexistent-local-xyz',
  })
  /* 本机可能真有缓存；只断言不抛异常且返回 string|null */
  assert.ok(exe === null || typeof exe === 'string')
})
