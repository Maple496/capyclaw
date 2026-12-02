/**
 * 有头/无头裁决纯函数单测：嵌入式强制无头（用户契约：浏览器只在主区镜像、不弹外部窗口），
 * 有头偏好在嵌入式失效；standalone 保持旧优先级；环境变量是两种形态的调试逃生口。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveHeadlessPolicy } from '../src/mcp/engine.mjs'

const EMBEDDED = { serviceHost: {} }

test('嵌入式：无论偏好/配置怎么说都无头（不弹外部窗口）', () => {
  assert.equal(resolveHeadlessPolicy({ ...EMBEDDED, prefs: { headless: false } }), true)
  assert.equal(resolveHeadlessPolicy({ ...EMBEDDED, prefs: { headless: true } }), true)
  assert.equal(resolveHeadlessPolicy({ ...EMBEDDED, engineConfig: { headless: false } }), true)
  assert.equal(resolveHeadlessPolicy({ ...EMBEDDED }), true)
})

test('嵌入式：显式环境变量仍可调试逃生', () => {
  assert.equal(resolveHeadlessPolicy({ ...EMBEDDED, env: { DSH_BROWSER_HEADLESS: 'false' }, prefs: { headless: true } }), false)
  assert.equal(resolveHeadlessPolicy({ ...EMBEDDED, env: { DSH_BROWSER_HEADLESS: '1' } }), true)
})

test('standalone：偏好 > cordis 配置 > 默认有头', () => {
  /* 显式传 env:{}：不依赖进程环境（同进程跑全套测试时其它文件可能设过
     DSH_BROWSER_HEADLESS，曾使本用例假失败）。 */
  assert.equal(resolveHeadlessPolicy({ env: {}, prefs: { headless: true } }), true)
  assert.equal(resolveHeadlessPolicy({ env: {}, prefs: { headless: false }, engineConfig: { headless: true } }), false)
  assert.equal(resolveHeadlessPolicy({ env: {}, engineConfig: { headless: true } }), true)
  assert.equal(resolveHeadlessPolicy({ env: {} }), false)
  assert.equal(resolveHeadlessPolicy({ env: {}, prefs: {} }), false)
})

test('standalone：环境变量优先于偏好', () => {
  assert.equal(resolveHeadlessPolicy({ env: { DSH_BROWSER_HEADLESS: 'true' }, prefs: { headless: false } }), true)
  assert.equal(resolveHeadlessPolicy({ env: { DSH_BROWSER_HEADLESS: 'no' }, prefs: { headless: true } }), false)
})
