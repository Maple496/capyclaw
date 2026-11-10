/**
 * 桥协议一致性测试（跨 suite 共用）：lease 状态机 / epoch fencing / 未回执批次过期。
 *
 * 这三条是 2026-11-07 事故的直接回归项：
 *   - 46 小时前登记的 owner 一直显示为“连接中”，工具因此白等 12s；
 *   - 换页面后旧 owner 的回执仍能改状态；
 *   - 41 条无人回执的命令在编辑器重连时被一次性重放。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { DocumentSession, PENDING_TTL } from '../src/session/index.mjs'
import { claimOwner, isOwnerLive, ownerState, ownerStatus, OWNER_TTL } from '../src/session/lease.mjs'
import { createMemoryBackend } from '../src/testing/index.mjs'

const now = () => Date.now() / 1000

function sessionOf(options = {}) {
  return new DocumentSession({
    backend: createMemoryBackend({}),
    documentKey: 'doc',
    initialDoc: { doc: { header: [], main: [], footer: [] } },
    ...options,
  })
}

/* ---------------- 状态机 ---------------- */

test('lease 状态机：unclaimed → live → stale（age 超过 TTL）', () => {
  const doc = {}
  assert.equal(ownerState(doc), 'unclaimed')
  assert.equal(ownerStatus(doc), null)
  assert.equal(isOwnerLive(doc), false)

  const t0 = 1000
  claimOwner(doc, 'tab-a', true, { app: 'canvas-editor' }, t0)
  assert.equal(ownerState(doc, t0 + 1), 'live')
  assert.equal(ownerState(doc, t0 + OWNER_TTL + 1), 'stale')

  const st = ownerStatus(doc, t0 + OWNER_TTL + 5)
  assert.equal(st.state, 'stale')
  assert.equal(st.live, false)
  assert.ok(st.age > OWNER_TTL)
  assert.equal(st.ttl, OWNER_TTL)
})

test('ownerStatus 暴露 epoch：同一人续约不加，换人才加', () => {
  const doc = {}
  const t0 = 2000
  const first = claimOwner(doc, 'tab-a', true, null, t0)
  assert.equal(first.epoch, 1)
  const renew = claimOwner(doc, 'tab-a', false, null, t0 + 3)
  assert.equal(renew.epoch, 1, '心跳续约不应改 epoch')
  const takeover = claimOwner(doc, 'tab-b', true, null, t0 + 4)
  assert.equal(takeover.epoch, 2, '换 owner 必须递增 epoch')
  assert.equal(doc.owner.id, 'tab-b')
})

test('stale owner 可被新页面直接抢占（不等 release）', () => {
  const doc = {}
  const t0 = 3000
  claimOwner(doc, 'gone-tab', true, { app: 'canvas-editor' }, t0)
  /* 超过 TTL：旧页面已经不在了，新页面 force=false 也应拿到所有权 */
  const result = claimOwner(doc, 'new-tab', false, null, t0 + OWNER_TTL + 1)
  assert.equal(result.ok, true)
  assert.equal(doc.owner.id, 'new-tab')
})

/* ---------------- fencing ---------------- */

test('ack 带 epoch：换 owner 后旧 epoch 的回执被丢弃', () => {
  const s = sessionOf()
  s.claim('tab-a', true, { app: 'canvas-editor' })
  s.push([{ cmd: 'undo', args: [] }], 'tab-a write')
  const seq = s.get().seq

  /* tab-b 接管（epoch+1） */
  const claimed = s.claim('tab-b', true, { app: 'canvas-editor' })
  assert.equal(claimed.epoch, 2)

  /* 旧页面的回执：seq 对得上，但 epoch 过期 → 不生效 */
  s.ack(seq, 1, '', 1)
  assert.notEqual(s.get().applied_seq, seq, '旧 epoch 的回执不能落盘')

  /* 新页面的回执：epoch 正确 → 生效 */
  s.ack(seq, 1, '', 2)
  assert.equal(s.get().applied_seq, seq)
})

/* ---------------- 未回执批次过期 ---------------- */

test('超过 pendingTtl 的批次在 claim 时作废，不再重放', () => {
  const s = sessionOf({ pendingTtl: 60 })
  s.claim('tab-a', true, { app: 'canvas-editor' })
  s.push([{ cmd: 'undo', args: [] }], '陈旧写入')
  const seq = s.get().seq
  assert.equal(s.pendingAge(), 0)

  /* 模拟 10 分钟没人回执 */
  s.get().pending_since = now() - 600
  assert.ok(s.pendingAge() > 500)

  const claimed = s.claim('tab-b', true, { app: 'canvas-editor' })
  assert.ok(claimed.expired, 'claim 应报告作废的批次')
  assert.equal(claimed.expired.seq, seq)
  assert.equal(s.get().applied_seq, seq, '作废后 applied_seq 追上 seq')
  assert.deepEqual(s.get().cmds, [], '命令被清空，重连不会重放')
  assert.match(s.get().error, /已过期/)
})

test('未过期的批次保留，不会被误作废', () => {
  const s = sessionOf({ pendingTtl: PENDING_TTL })
  s.claim('tab-a', true, null)
  s.push([{ cmd: 'undo', args: [] }], '刚写入')
  const seq = s.get().seq
  const claimed = s.claim('tab-b', true, { app: 'canvas-editor' })
  assert.equal(claimed.expired, undefined)
  assert.equal(s.get().applied_seq, 0)
  assert.equal(s.get().cmds.length, 1)
  assert.equal(s.get().seq, seq)
})

/* ---------------- 截图选项 ---------------- */

test('截图请求可以带渲染选项，随 shot_req 一起存进会话', () => {
  const s = sessionOf({})
  s.shotRequest({ indices: [2], width: 1200, quality: 0.8, format: 'jpeg' })
  const doc = s.get()
  assert.equal(doc.shot_req, 1)
  assert.deepEqual(doc.shot_opts, { indices: [2], width: 1200, quality: 0.8, format: 'jpeg' })

  /* 结果回写不动选项：状态里还能看出上一张图是什么请求 */
  s.shotResult(1, 'data:image/jpeg;base64,AAAA')
  assert.deepEqual(s.get().shot_opts, { indices: [2], width: 1200, quality: 0.8, format: 'jpeg' })
})

test('截图选项走白名单：越界宽度被夹紧，未知键与非法值丢弃', () => {
  const s = sessionOf({})
  s.shotRequest({
    indices: [2, 2, -1, 'x', 5], width: 99999, quality: 4, format: 'bmp', danger: 'x',
  })
  assert.deepEqual(s.get().shot_opts, { indices: [2, 5], width: 2400 })
})

test('不带选项的截图请求（老客户端）仍然合法：整份拼图', () => {
  const s = sessionOf({})
  s.shotRequest()
  assert.equal(s.get().shot_req, 1)
  assert.equal(s.get().shot_opts, null)
  s.shotRequest({})
  assert.equal(s.get().shot_opts, null)
  assert.equal(s.get().shot_req, 2)
})
