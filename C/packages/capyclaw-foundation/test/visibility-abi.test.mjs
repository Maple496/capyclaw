/**
 * 表面生命周期 ABI（abi/visibility.mjs）的测试。
 * 协议常量是宿主/iframe 两侧的唯一真源；这里钉死形状与归一化语义。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  SURFACE_LIFECYCLE_VERSION,
  VISIBILITY_ACK_MESSAGE,
  VISIBILITY_DEFAULTS,
  VISIBILITY_MESSAGE,
  VISIBILITY_STATES,
  assertSurfaceLifecycle,
  isVisibilityState,
  normalizeVisibilityState,
  surfaceLifecycleCapability,
} from '../abi/visibility.mjs'
import * as abi from '../abi/index.mjs'

test('协议常量形状稳定（宿主与 iframe 两侧都按它对账）', () => {
  assert.equal(VISIBILITY_MESSAGE, 'capyclaw:workbench:visibility')
  assert.equal(VISIBILITY_ACK_MESSAGE, 'capyclaw:workbench:visibility-ack')
  assert.deepEqual([...VISIBILITY_STATES], ['foreground', 'background', 'hidden', 'detached'])
  assert.equal(SURFACE_LIFECYCLE_VERSION, '1.0.0')
  assert.equal(VISIBILITY_DEFAULTS.detachAfterMs, 120000)
  assert.equal(VISIBILITY_DEFAULTS.visibilityAckTimeoutMs, 1500)
  assert.equal(VISIBILITY_DEFAULTS.hiddenGraceMs, 250)
})

test('ABI 入口统一导出（应用插件只 import abi 入口）', () => {
  assert.equal(abi.VISIBILITY_MESSAGE, VISIBILITY_MESSAGE)
  assert.equal(abi.normalizeVisibilityState, normalizeVisibilityState)
  assert.equal(abi.surfaceLifecycleCapability, surfaceLifecycleCapability)
})

test('归一化：非法/缺省退回 foreground（宁可多渲染，不可假挂起）', () => {
  for (const state of VISIBILITY_STATES) {
    assert.equal(normalizeVisibilityState(state), state)
    assert.equal(isVisibilityState(state), true)
  }
  for (const bad of [undefined, null, '', 'HIDDEN', 'paused', 42, {}]) {
    assert.equal(normalizeVisibilityState(bad), 'foreground')
    assert.equal(isVisibilityState(bad), false)
  }
})

test('注册能力名：<ns>.surfaceLifecycle', () => {
  assert.deepEqual(surfaceLifecycleCapability('ppt'), { 'ppt.surfaceLifecycle': '1.0.0' })
  assert.deepEqual(surfaceLifecycleCapability('canvas'), { 'canvas.surfaceLifecycle': '1.0.0' })
  assert.throws(() => surfaceLifecycleCapability('Bad Name'), /kebab-case/)
})

test('生命周期声明校验：四钩子齐 + 无头兜底声明', () => {
  const good = {
    hooks: ['onVisibility', 'suspendRender', 'resumeRender', 'rehydrate'],
    headlessObservation: true,
  }
  assert.deepEqual(assertSurfaceLifecycle(good), { ok: true, issues: [] })
  const missing = assertSurfaceLifecycle({ hooks: ['onVisibility'], headlessObservation: true })
  assert.equal(missing.ok, false)
  assert.equal(missing.issues.length, 3)
  const noHeadless = assertSurfaceLifecycle({ ...good, headlessObservation: false })
  assert.equal(noHeadless.ok, false)
  assert.match(noHeadless.issues.join(';'), /无头兜底/)
})