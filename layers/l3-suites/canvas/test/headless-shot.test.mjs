/**
 * 无头观察兜底（表面生命周期标准 §7）Canvas 截图线回归：
 *   1. 无 owner → 影子 live → 截图成功（shadow-aware 等待，不立即放弃）。
 *   2. 一直无 owner → deadline 诚实报错，区分影子可用/禁用/未启用，文案只说下一步。
 *   3. 写路径（requireEditor / canvas_view）仍毫秒级快速失败（标准 P2 硬要求）。
 *   4. /status 附加只读字段 shadow_display（进程内投影 + 桥路由投影，additive）。
 *
 * 底座照 capabilities.test.mjs：直接 import src 能力 + mock ctx 端口，不起 relay。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { viewCapability } from '../src/mcp/tools/capabilities/view.mjs'
import {
  requireEditor, setLocalSession, setShadowProbe, getStatus,
} from '../src/mcp/bridge-client.mjs'
import { setTuning, resetTuning } from '../src/server/tuning.mjs'

const toolOf = (cap, name) => cap.tools.find((t) => t.name === name)
const screenshot = toolOf(viewCapability, 'canvas_screenshot')
const view = toolOf(viewCapability, 'canvas_view')

/* 加速等待节奏：deadline = shadowReconcileMs*2 + shadowWaitMarginMs = 80ms。
 * 成功用例只需 1~2 个 poll；失败用例等满 ~80ms，避免真等 12s。 */
test.before(() => {
  setTuning({ shadowWaitPollMs: 10, shadowReconcileMs: 30, shadowWaitMarginMs: 20 })
})
test.after(() => {
  resetTuning()
  setLocalSession(null)
  setShadowProbe(null)
})

const noOwner = (shadow) => ({
  seq: 0, applied_seq: 0, owner: null, editor_state: 'unclaimed', shadow_display: shadow,
})
const shadowLive = () => ({
  seq: 1, applied_seq: 1,
  owner: { id: 'shadow-default', age: 0.1, epoch: 1, live: true, state: 'live', ttl: 10, shadow: true },
  editor_state: 'live',
  shadow_display: { available: true, disabled: false },
})

/* mock ctx：status.get 按序列返回（末项重复），editor.require 故意抛错——
 * 截图改走 requireShotOwner 后绝不该再碰写路径的 require。 */
function mockCtx(statusSeq) {
  let calls = 0
  let requested = 0
  let requireCalls = 0
  const ctx = {
    status: {
      get: async () => {
        const st = statusSeq[Math.min(calls, statusSeq.length - 1)]
        calls += 1
        return st
      },
      editorUrl: () => 'http://127.0.0.1:39313/',
    },
    editor: {
      require: async () => { requireCalls += 1; throw Object.assign(new Error('不应走写路径 require'), { code: 'EDITOR_OFFLINE' }) },
      requestShot: async () => { requested += 1; return { shot_req: 1 } },
      waitForShot: async () => ({ req: 1, data: 'data:image/jpeg;base64,QUJD' }),
      getShot: async () => ({ req: 1, data: 'data:image/jpeg;base64,QUJD' }),
    },
  }
  return { ctx, stats: () => ({ calls, requested, requireCalls }) }
}

test('截图：无 owner → 影子 live → 等到后走原 requestShot 流程', async () => {
  const { ctx, stats } = mockCtx([noOwner({ available: true, disabled: false }), shadowLive()])
  const out = await screenshot.handler({}, ctx)
  assert.ok(stats().calls >= 2, '应轮询 getStatus 等影子补位')
  assert.equal(stats().requireCalls, 0, '截图不应再走写路径 requireEditor')
  assert.equal(stats().requested, 1)
  const img = out.content.find((c) => c.type === 'image')
  assert.equal(img.mimeType, 'image/jpeg')
  assert.equal(img.data, 'QUJD')
})

test('截图：一直无 owner（影子可用）→ deadline 诚实报错，提示稍后重试/打开面板', async () => {
  const { ctx, stats } = mockCtx([noOwner({ available: true, disabled: false })])
  const started = Date.now()
  await assert.rejects(() => screenshot.handler({}, ctx), (err) => {
    assert.equal(err.code, 'EDITOR_OFFLINE')
    assert.match(err.message, /稍后重试/)
    assert.match(err.message, /打开 http/)
    assert.doesNotMatch(err.message, /playwright/)
    return true
  })
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 70, `应等满 deadline(~80ms)，实际 ${elapsed}ms`)
  assert.ok(elapsed < 1000, `不应真等 12s，实际 ${elapsed}ms`)
  assert.equal(stats().requested, 0, '无 owner 不应发截图请求')
})

test('截图：影子禁用（playwright 缺席）→ 报错给恢复办法，不提示稍后重试', async () => {
  const { ctx } = mockCtx([noOwner({ available: false, disabled: true })])
  await assert.rejects(() => screenshot.handler({}, ctx), (err) => {
    assert.equal(err.code, 'EDITOR_OFFLINE')
    assert.match(err.message, /无头截图不可用/)
    assert.match(err.message, /playwright-core|Chromium/)
    assert.match(err.message, /SHADOW_CHROMIUM_PATH/)
    assert.doesNotMatch(err.message, /稍后重试/)
    return true
  })
})

test('截图：影子未启用（shadowDisplay 关闭/资产缺失）→ 报错说明启用办法', async () => {
  const { ctx } = mockCtx([noOwner({ available: false, disabled: false })])
  await assert.rejects(() => screenshot.handler({}, ctx), (err) => {
    assert.equal(err.code, 'EDITOR_OFFLINE')
    assert.match(err.message, /无头截图不可用/)
    assert.match(err.message, /shadowDisplay/)
    return true
  })
})

test('截图：/status 无 shadow_display（旧 relay）→ 仍诚实报错不崩溃', async () => {
  const { ctx } = mockCtx([noOwner(undefined)])
  await assert.rejects(() => screenshot.handler({}, ctx), (err) => {
    assert.equal(err.code, 'EDITOR_OFFLINE')
    assert.match(err.message, /稍后重试|打开 http/)
    return true
  })
})

test('写路径：requireEditor 无 owner 时毫秒级快速失败（不等影子）', async () => {
  setLocalSession({ get: () => ({ seq: 0, applied_seq: 0, owner: null }) })
  const started = Date.now()
  await assert.rejects(() => requireEditor(), (err) => {
    assert.equal(err.code, 'EDITOR_OFFLINE')
    return true
  })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1000, `写路径应秒失败，实际 ${elapsed}ms`)
  setLocalSession(null)
})

test('写路径：canvas_view 仍走 requireEditor 快速失败，不轮询影子', async () => {
  setLocalSession({ get: () => ({ seq: 0, applied_seq: 0, owner: null }) })
  let statusCalls = 0
  let wrote = 0
  const ctx = {
    status: {
      get: async () => { statusCalls += 1; return noOwner({ available: true, disabled: false }) },
      editorUrl: () => 'http://127.0.0.1:39313/',
    },
    editor: { require: requireEditor },
    doc: { write: async () => { wrote += 1; return { ok: true, seq: 1, applied: 1 } } },
  }
  const started = Date.now()
  await assert.rejects(() => view.handler({ cmd: 'pageMode', value: 'paging' }, ctx), (err) => {
    assert.equal(err.code, 'EDITOR_OFFLINE')
    return true
  })
  assert.ok(Date.now() - started < 1000, 'canvas_view 应秒失败')
  assert.equal(wrote, 0, '掉线时不应下发写命令')
  assert.equal(statusCalls, 0, 'canvas_view 不应自行轮询 status 等影子')
  setLocalSession(null)
})

test('/status 进程内投影携带 shadow_display（setShadowProbe）', async () => {
  setLocalSession({ get: () => ({ seq: 0, applied_seq: 0, owner: null }) })
  setShadowProbe(() => ({ available: true, disabled: false }))
  const st = await getStatus()
  assert.deepEqual(st.shadow_display, { available: true, disabled: false })
  setShadowProbe(null)
  const st2 = await getStatus()
  assert.equal(st2.shadow_display, null)
  setLocalSession(null)
})

test('/status 桥路由附加 shadow_display（additive，不破坏既有字段）', async () => {
  const { createBridgeRoutes } = await import('../src/server/routes/bridge.mjs')
  const { BASE_PATH } = await import('../src/server/constants.mjs')
  const store = { get: () => ({ seq: 3, applied_seq: 3, applied: 3, doc: { main: [{}] }, owner: null }) }
  const u = new URL('http://127.0.0.1' + BASE_PATH + '/status')

  const capture = async (routes) => {
    const route = Array.isArray(routes) ? routes[0] : routes
    let captured = null
    const res = {
      destroyed: false,
      writableEnded: false,
      writeHead() {},
      end(body) { captured = body ? JSON.parse(body) : null; this.writableEnded = true },
    }
    const handled = await route({ method: 'GET' }, res, u)
    assert.equal(handled, true)
    return captured
  }

  const withProbe = await capture(createBridgeRoutes({ store, getShadowDisplay: () => ({ available: true, disabled: false }) }))
  assert.deepEqual(withProbe.shadow_display, { available: true, disabled: false })
  assert.equal(withProbe.seq, 3)
  assert.equal(withProbe.bridge, 'canvas-workbench')
  assert.equal(withProbe.has_doc, true)

  /* 未注入探针（旧装配）→ 不附加字段，既有字段不变（向后兼容）。 */
  const withoutProbe = await capture(createBridgeRoutes({ store }))
  assert.equal(withoutProbe.shadow_display, undefined)
  assert.equal(withoutProbe.seq, 3)
  assert.equal(withoutProbe.bridge, 'canvas-workbench')
})
