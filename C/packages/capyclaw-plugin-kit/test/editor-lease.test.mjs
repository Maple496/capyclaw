/**
 * editor 租约 P2 回归：默认 TTL 与文档 owner 租约（OWNER_TTL=10s）对齐。
 * 两条租约线共用「心跳 3s、TTL 10s」并发协议，编辑器判活不再比文档慢半拍。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createEditorLease } from '../src/editor/lease.mjs'

test('默认 TTL=10s：过期 owner 可被正常 claim 抢占（原 15s 不一致）', () => {
  const lease = createEditorLease()
  assert.equal(lease.claim('win-a').ok, true)
  /* 未过期：别人不能抢。 */
  assert.equal(lease.claim('win-b').ok, false)
  assert.equal(lease.isLive(), true)

  const realNow = Date.now
  try {
    /* 快进 11s（>10s TTL）：旧 owner 失活，新窗口无需 force 即可接管。 */
    Date.now = () => realNow() + 11_000
    assert.equal(lease.isLive(), false, 'TTL 10s 后旧 owner 必须失活')
    const taken = lease.claim('win-b')
    assert.equal(taken.ok, true, '过期后应允许正常抢占')
    assert.equal(taken.owner, 'win-b')
  } finally {
    Date.now = realNow
  }
})

test('TTL 边界内（9s）仍判活，不得误抢', () => {
  const lease = createEditorLease()
  lease.claim('win-a')
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 9_000
    assert.equal(lease.isLive(), true)
    assert.equal(lease.claim('win-b').ok, false)
  } finally {
    Date.now = realNow
  }
})

test('显式 ttl 参数仍生效；force/release 语义不回归', () => {
  const lease = createEditorLease({ ttl: 2 })
  lease.claim('a')
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 3_000
    assert.equal(lease.isLive(), false, '自定义 ttl=2 应 3s 后失活')
  } finally {
    Date.now = realNow
  }
  assert.equal(lease.claim('b', true).ok, true, 'force 永远可抢')
  assert.equal(lease.release('b').ok, true)
  assert.equal(lease.isLive(), false)
  assert.equal(lease.status(), null)
})