/**
 * 桥/模型声明（ABI 层）测试：声明形状、能力映射、声明与运行时对账。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BRIDGE_CAPABILITY, DOC_MODEL_CAPABILITY, BRIDGE_PROTOCOL_VERSION, DOC_MODEL_VERSION,
  assertBridgeRuntime, bridgeCapabilities, bridgeConsumerRequirements, declareBridge,
} from '../abi/bridge.mjs'

test('declareBridge：默认协议版本，模型可为空', () => {
  const decl = declareBridge({ id: 'canvas-workbench' })
  assert.equal(decl.protocol, BRIDGE_PROTOCOL_VERSION)
  assert.equal(decl.model, null)
  assert.equal(decl.editor, 'required')
  assert.ok(Object.isFrozen(decl))
})

test('declareBridge：非法 id / 版本 / editor 都拒绝', () => {
  assert.throws(() => declareBridge({ id: 'Canvas Workbench' }), /kebab-case/)
  assert.throws(() => declareBridge({ id: 'x', protocol: '1.0' }), /protocol/)
  assert.throws(() => declareBridge({ id: 'x', model: 'v1' }), /model/)
  assert.throws(() => declareBridge({ id: 'x', editor: 'sometimes' }), /editor/)
})

test('bridgeCapabilities：有模型才输出 doc.model', () => {
  assert.deepEqual(bridgeCapabilities({ id: 'browser-workbench' }), {
    [BRIDGE_CAPABILITY]: BRIDGE_PROTOCOL_VERSION,
  })
  const withModel = bridgeCapabilities({ id: 'canvas-workbench', model: DOC_MODEL_VERSION })
  assert.equal(withModel[DOC_MODEL_CAPABILITY], DOC_MODEL_VERSION)
})

test('bridgeConsumerRequirements：skill 包按需声明模型依赖', () => {
  const req = bridgeConsumerRequirements('canvas', { needsModel: true })
  assert.equal(req['canvas.runtime'], `^${BRIDGE_PROTOCOL_VERSION}`)
  assert.equal(req[DOC_MODEL_CAPABILITY], `^${DOC_MODEL_VERSION}`)
  const plain = bridgeConsumerRequirements('browser')
  assert.equal(plain[DOC_MODEL_CAPABILITY], undefined)
})

test('assertBridgeRuntime：声明与运行时一致才通过', () => {
  const decl = declareBridge({ id: 'canvas-workbench', model: DOC_MODEL_VERSION })
  const ok = assertBridgeRuntime(decl, { id: 'canvas-workbench', protocol: '1.0.0', model: '1.0.0' })
  assert.equal(ok.ok, true)

  const missing = assertBridgeRuntime(decl, undefined)
  assert.equal(missing.ok, false)
  assert.match(missing.issues[0], /bridgeInfo/)

  const drift = assertBridgeRuntime(decl, { id: 'canvas-workbench', protocol: '1.0.0', model: '2.0.0' })
  assert.equal(drift.ok, false)
  assert.match(drift.issues.join(' '), /模型版本不一致/)

  const stale = assertBridgeRuntime(decl, { id: 'ppt-workbench', protocol: '0.9.0', model: null })
  assert.equal(stale.ok, false)
  assert.equal(stale.issues.length, 3)
})
