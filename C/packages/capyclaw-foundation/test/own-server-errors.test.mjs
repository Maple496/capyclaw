import test from 'node:test'
import assert from 'node:assert/strict'

import { createLoader, definePlugin, ownServer } from '../abi/index.mjs'
import { createOwnServerAdapter } from '../lib/adapters/own-server.mjs'

/* 忠实模拟真实 res：已 end 再 end 会抛 ERR_STREAM_WRITE_AFTER_END（正是 P0-2 的崩溃源）。 */
function fakeRes() {
  return {
    headersSent: false, writableEnded: false, destroyed: false, statusCode: null, ends: 0, body: null,
    writeHead(code) { this.headersSent = true; this.statusCode = code },
    end(body) {
      if (this.writableEnded) throw Object.assign(new Error('write after end'), { code: 'ERR_STREAM_WRITE_AFTER_END' })
      this.writableEnded = true; this.ends += 1; this.body = body
    },
  }
}

function fakeApp(calls, { closeThrows = false } = {}) {
  return {
    use(fn) { this._handler = fn; return () => {} },
    async listen() { calls.push('listen'); return { url: 'http://127.0.0.1:1' } },
    async close() { calls.push('close'); if (closeThrows) throw new Error('close-boom') },
  }
}

function mountWith(impl, { closeThrows = false } = {}) {
  const calls = []
  const app = fakeApp(calls, { closeThrows })
  const adapter = createOwnServerAdapter({ host: { http: () => ({ createApp: () => app }) }, log: null })
  const loader = createLoader({ adapters: { 'own-server@1': adapter } })
  const handle = loader.mount(definePlugin({ name: 'own-err', implements: [ownServer({ port: () => 0, ...impl })] }), {}, { os: {} })
  return { handle, app, calls }
}

const flush = () => new Promise((r) => setImmediate(r))

/* ---- P0-1：impl.stop 抛错不得跳过 app.close（端口/监听器泄漏） ---- */

test('P0-1 impl.stop 抛错 → app.close 仍被调用，dispose 报失败但资源已释放', async () => {
  const { handle, calls } = mountWith({
    id: 'relay', handler(_req, res) { res.end('ok') },
    stop() { throw new Error('stop-boom') },
  })
  await handle.waitUntilReady()
  const result = await handle.dispose()
  assert.ok(calls.includes('close'), 'impl.stop 抛错后 app.close 必须仍执行（旧代码会跳过→端口泄漏）')
  assert.equal(result.ok, false, 'dispose 应报告失败（保留所有权语义）')
  assert.ok(result.errors.length > 0)
})

test('P0-1 impl.stop 与 app.close 都抛错 → 两者都被尝试，错误都被记录', async () => {
  const { handle, calls } = mountWith({
    id: 'relay', handler(_req, res) { res.end('ok') },
    stop() { throw new Error('stop-boom') },
  }, { closeThrows: true })
  await handle.waitUntilReady()
  const result = await handle.dispose()
  assert.ok(calls.includes('close'), 'close 必须被尝试')
  assert.equal(result.ok, false)
  assert.ok(result.errors.length >= 1)
})

test('P0-1 正常 dispose 仍按 stop→close 顺序', async () => {
  const order = []
  const { handle, calls } = mountWith({
    id: 'relay', handler(_req, res) { res.end('ok') },
    stop() { order.push('stop') },
  })
  await handle.waitUntilReady()
  const result = await handle.dispose()
  assert.equal(result.ok, true)
  assert.deepEqual(order, ['stop'])
  assert.ok(calls.includes('close'))
})

/* ---- P0-2：handler 已 res.end 后再失败，不得 write-after-end（未捕获 rejection 崩宿主） ---- */

test('P0-2 异步 handler 先 end 后 reject → 不再写、无未捕获 rejection', async () => {
  const unhandled = []
  const onUnhandled = (e) => unhandled.push(e)
  process.on('unhandledRejection', onUnhandled)
  try {
    let rejectLate
    const late = new Promise((_, rej) => { rejectLate = rej })
    const { handle, app } = mountWith({
      id: 'relay', handler(_req, res) { res.end('ok'); return late },
    })
    await handle.waitUntilReady()
    const res = fakeRes()
    app._handler({ url: '/x' }, res, { pathname: '/x' })
    rejectLate(new Error('late-boom'))
    await flush(); await flush()
    assert.equal(res.ends, 1, '已结束的响应不得被再次 end')
    assert.deepEqual(unhandled, [], '不得产生未捕获 rejection')
    await handle.dispose()
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
})

test('P0-2 同步 handler 先 end 后 throw → 不再写', async () => {
  const { handle, app } = mountWith({
    id: 'relay', handler(_req, res) { res.end('ok'); throw new Error('sync-boom') },
  })
  await handle.waitUntilReady()
  const res = fakeRes()
  app._handler({ url: '/x' }, res, { pathname: '/x' })
  assert.equal(res.ends, 1)
  await handle.dispose()
})

test('P0-2 handler 未 end 即失败 → 正常写 500', async () => {
  const { handle, app } = mountWith({
    id: 'relay', handler() { throw new Error('early-boom') },
  })
  await handle.waitUntilReady()
  const res = fakeRes()
  app._handler({ url: '/x' }, res, { pathname: '/x' })
  assert.equal(res.statusCode, 500)
  assert.equal(res.ends, 1)
  assert.ok(String(res.body).includes('handler failed'))
  await handle.dispose()
})

test('P0-2 已发 headers 但未 end 时失败 → 只 end 不重复 writeHead', async () => {
  const { handle, app } = mountWith({
    id: 'relay', handler(_req, res) { res.writeHead(200); throw new Error('mid-boom') },
  })
  await handle.waitUntilReady()
  const res = fakeRes()
  app._handler({ url: '/x' }, res, { pathname: '/x' })
  assert.equal(res.statusCode, 200, '不得覆盖已发送的状态码')
  assert.equal(res.ends, 1)
  await handle.dispose()
})