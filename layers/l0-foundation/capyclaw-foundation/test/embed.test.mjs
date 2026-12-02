/**
 * 嵌入握手协议测试（内核唯一实现 `lib/workbench/embed.mjs`）。
 * 2026-12-02 从 @capyclaw/suite-kit 迁入：协议原语随面装配一起下沉内核，
 * 套件侧不再保留副本（单一真源）。
 * 跑法：node --test --test-isolation=none test/embed.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EMBED_PROTOCOL_VERSION, EMBED_MESSAGE_TYPES, isLocalOrigin,
  makeInitMessage, makeReadyMessage, makeEventMessage, validateEmbedMessage,
} from '../lib/workbench/embed.mjs'

const ORIGIN = 'http://127.0.0.1:8123'

test('isLocalOrigin：只信本地同源', () => {
  assert.equal(isLocalOrigin('http://127.0.0.1:8123'), true)
  assert.equal(isLocalOrigin('http://localhost'), true)
  assert.equal(isLocalOrigin('http://localhost:3000'), true)
  assert.equal(isLocalOrigin('https://evil.example'), false)
  assert.equal(isLocalOrigin('http://192.168.1.5:8123'), false)
  assert.equal(isLocalOrigin('null'), false)
  assert.equal(isLocalOrigin(null), false)
})

test('init：父→子，携带嵌入上下文', () => {
  const m = makeInitMessage({ sessionId: 's1', workId: 'ppt:deck:s1', parentOrigin: ORIGIN, embedPath: '/capyclaw/ppt' })
  assert.equal(m.type, EMBED_MESSAGE_TYPES.init)
  assert.equal(m.protocolVersion, EMBED_PROTOCOL_VERSION)
  assert.equal(m.mode, 'embedded')
  assert.equal(m.sessionId, 's1')
  assert.ok(Object.isFrozen(m))
  assert.equal(validateEmbedMessage(m, { direction: 'to-child' }).ok, true)
})

test('init 拒绝非本地 origin / 缺 sessionId', () => {
  assert.throws(() => makeInitMessage({ sessionId: 's1', parentOrigin: 'https://evil.example' }), /本地同源/)
  assert.throws(() => makeInitMessage({ parentOrigin: ORIGIN }), /sessionId/)
})

test('ready：子→父，声明套件与嵌入地址', () => {
  const m = makeReadyMessage({ suite: 'ppt', embedPath: '/capyclaw/ppt', workId: 'ppt:deck:s1' })
  assert.equal(m.type, EMBED_MESSAGE_TYPES.ready)
  assert.equal(m.suite, 'ppt')
  assert.equal(validateEmbedMessage(m, { direction: 'to-parent' }).ok, true)
  assert.throws(() => makeReadyMessage({ suite: 'ppt', embedPath: 'capyclaw/ppt' }), /embedPath/)
  assert.throws(() => makeReadyMessage({ embedPath: '/x' }), /suite/)
})

test('event：子→父转发统一事件（产物/确认闸）', () => {
  const m = makeEventMessage({ event: { kind: 'confirm', capability: 'bilibili.publish', payload: { title: 'demo' } } })
  assert.equal(m.type, EMBED_MESSAGE_TYPES.event)
  assert.equal(m.event.kind, 'confirm')
  assert.ok(Object.isFrozen(m.event))
  assert.equal(validateEmbedMessage(m, { direction: 'to-parent' }).ok, true)
  assert.throws(() => makeEventMessage({ event: { kind: 'bogus' } }), /kind/)
})

test('方向校验：init 只 to-child，ready/event 只 to-parent', () => {
  const init = makeInitMessage({ sessionId: 's1', parentOrigin: ORIGIN })
  const ready = makeReadyMessage({ suite: 'ppt', embedPath: '/capyclaw/ppt' })
  assert.equal(validateEmbedMessage(init, { direction: 'to-parent' }).ok, false)
  assert.equal(validateEmbedMessage(ready, { direction: 'to-child' }).ok, false)
  assert.equal(validateEmbedMessage(init, {}).ok, false)
})

test('协议版本不符 / 非法消息拒绝', () => {
  const ready = makeReadyMessage({ suite: 'ppt', embedPath: '/capyclaw/ppt' })
  assert.equal(validateEmbedMessage({ ...ready, protocolVersion: 99 }, { direction: 'to-parent' }).ok, false)
  assert.equal(validateEmbedMessage(null, { direction: 'to-parent' }).ok, false)
  assert.equal(validateEmbedMessage({ type: 'capyclaw:embed:event', protocolVersion: 1, event: { kind: 'nope' } }, { direction: 'to-parent' }).ok, false)
})
