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

/* ---------------- 真实窗口 > 影子（P0-2 回归） ---------------- */

test('活影子 owner 被真实窗口的礼貌 claim 拿回（视同 force，epoch+1）', () => {
  const doc = {}
  const t0 = 4000
  /* 影子先占（兜底无头渲染，meta.shadow=true） */
  claimOwner(doc, 'shadow-1', false, { shadow: true }, t0)
  assert.equal(doc.owner.id, 'shadow-1')
  /* 真实窗口回来：firstClaim 已耗尽只剩礼貌 claim，但上报能力 meta → 应拿回 */
  const result = claimOwner(doc, 'real-1', false, { app: 'ppt-editor' }, t0 + 2)
  assert.equal(result.ok, true, '真实窗口礼貌 claim 应从活影子手里拿回所有权')
  assert.equal(result.epoch, 2, '换人必须 epoch+1（影子旧回执被 fencing）')
  assert.equal(doc.owner.id, 'real-1')
  assert.equal(doc.owner.meta.app, 'ppt-editor')
  assert.notEqual(doc.owner.meta.shadow, true)
})

test('P0-2 全链路：真实窗口睡眠超 TTL 被影子抢占，醒来礼貌 claim 仍能拿回', () => {
  const doc = {}
  const t0 = 5000
  /* 真实窗口首次 force 认领（firstClaim 仅此一次） */
  claimOwner(doc, 'real-1', true, { app: 'ppt-editor' }, t0)
  /* 睡眠超过 TTL，影子礼貌 claim 借 stale 抢占 */
  const shadowTake = claimOwner(doc, 'shadow-1', false, { shadow: true }, t0 + OWNER_TTL + 2)
  assert.equal(shadowTake.ok, true)
  assert.equal(doc.owner.id, 'shadow-1')
  /* 真实窗口醒来：firstClaim 已耗尽，只剩礼貌 claim——修复前这里永久被拒 */
  const wake = claimOwner(doc, 'real-1', false, { app: 'ppt-editor' }, t0 + OWNER_TTL + 3)
  assert.equal(wake.ok, true, '醒来后必须能拿回，否则永久待命、本地编辑不回推')
  assert.equal(doc.owner.id, 'real-1')
  assert.equal(wake.epoch, 3)
})

test('影子之间不互抢：活影子拒绝另一影子的礼貌 claim', () => {
  const doc = {}
  const t0 = 6000
  claimOwner(doc, 'shadow-1', false, { shadow: true }, t0)
  const result = claimOwner(doc, 'shadow-2', false, { shadow: true }, t0 + 1)
  assert.equal(result.ok, false)
  assert.equal(doc.owner.id, 'shadow-1')
})

test('旧页面（无 meta）不能礼貌抢活影子；真实 owner 也不被礼貌抢（无回归）', () => {
  const doc = {}
  const t0 = 7000
  claimOwner(doc, 'shadow-1', false, { shadow: true }, t0)
  assert.equal(claimOwner(doc, 'old-tab', false, null, t0 + 1).ok, false, '无 meta 旧页面不触发真实>影子')
  /* 换成真实 owner 后，另一真实窗口礼貌 claim 仍被拒（尊重活真实 owner） */
  claimOwner(doc, 'real-1', true, { app: 'ppt-editor' }, t0 + 2)
  assert.equal(claimOwner(doc, 'real-2', false, { app: 'ppt-editor' }, t0 + 3).ok, false, '真实>影子不应误伤真实 owner 之间的仲裁')
  assert.equal(doc.owner.id, 'real-1')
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

/* ---------------- UI 写路径留痕（state 镜像进 journal） ---------------- */

test('state 镜像回推记一条 state journal 事件（与 push/applied 同一本账）', () => {
  const s = sessionOf({})
  s.push([{ cmd: 'undo', args: [] }], 'agent 写入')
  s.applyServer(s.get().seq, 1, '')
  const seq = s.get().seq

  s.state({ header: [], main: [{ id: 'x' }], footer: [] }, seq)
  const events = s.backend.journalTail(16)
  const stateEvents = events.filter((e) => e.type === 'state')
  assert.equal(stateEvents.length, 1, '镜像回推必须留痕')
  assert.equal(stateEvents[0].seq, seq)
  assert.equal(stateEvents[0].stateSeq, seq)
  /* 镜像确实落进文档 */
  assert.deepEqual(s.get().doc.main, [{ id: 'x' }])
})

test('旧 seq 的镜像被丢弃，但仍记 state 事件（便于诊断「为什么没生效」）', () => {
  const s = sessionOf({})
  s.push([{ cmd: 'undo', args: [] }], '新写入')
  const seq = s.get().seq
  s.state({ main: ['new'] }, seq)

  /* 旧 seq 镜像：applyState 丢弃，文档不变，但 journal 仍记一条 */
  s.state({ main: ['stale'] }, seq - 1)
  assert.deepEqual(s.get().doc.main, ['new'], '旧 seq 镜像不能覆盖新文档')
  const stateEvents = s.backend.journalTail(16).filter((e) => e.type === 'state')
  assert.equal(stateEvents.length, 2, '被丢弃的镜像也留痕')
})
