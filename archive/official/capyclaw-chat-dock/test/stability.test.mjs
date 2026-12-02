/**
 * 生产级稳定性测试：在压力测试之上，专门盯「长时间运行不劣化」与「异常环境不致命」。
 *
 * 八组（闸门/宽度采纳已整体退役：内容全程可见，唯一隐藏档=sidebarLost）：
 *   1. 泄漏归零 —— 60 轮 开/切/关（close no-op），rAF / 定时器归零、observer 相对基线不累积。
 *   2. 存储韧性 —— getItem/setItem 抛错、坏 JSON、NaN/畸形/超大落盘矩形，都不致命。
 *   3. rAF 饥饿 —— 后台页节流下 rAF 不触发，内容仍可见、几何追帧单循环不叠。
 *   4. 测量异常 —— 卡/座位/主区 0 矩形（脱挂）、getBoundingClientRect 抛错、NaN，不崩溃不出 NaN 几何。
 *   5. 极端视口 —— 0×0 / 1×1 / 5000×3000 / 200×150，开关切不崩溃、几何有限。
 *   6. 落定性质 —— 任意操作爆发动后推进 3.5s，内容可见、无掩码/锁宽残留、无 settle 泄漏。
 *   7. 深 fuzz —— 6 种子 × 1000 步（含存储抛错、setRect/re-open、双 toggle），不变量全程成立。
 *   8. 持久化不变量 —— 首开即落盘；落盘宽始终=全出血列宽。
 *
 * 假宿主骨架与不变量统一在 ./_host.mjs（与 stress.test.mjs 同一份，绝不各写一套）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clock, bootStress, invariants, emulateLock, mulberry32, CARD_WIDTHS,
  NATIVE_KEY, SETTLE_ATTR, SETTLE_W_VAR, seatMetrics,
} from './_host.mjs'

/* ── 1. 泄漏归零（固定存在：close no-op，observer 常驻→相对基线不累积）───────── */
test('稳定性：60 轮 开/切/关 循环后 settle/rAF/定时器归零、observer 相对基线不累积', () => {
  clock.reset()
  const b = bootStress({ card: true })
  const defects = []
  const N = b.internals.NATIVE
  const roBase = b.host.resizeObservers.length
  const moBase = b.host.observers.length
  for (let i = 0; i < 60; i += 1) {
    b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
    clock.frames(2)
    b.host.switchSession({ card: true, cardWidth: CARD_WIDTHS[i % CARD_WIDTHS.length], loading: i % 2 === 0 })
    clock.frames(1)
    b.chat.close() /* 固定存在：no-op */
    clock.advance(3500) /* 切会话几何追帧落定后再查泄漏 */
    assert.ok(!N.settleRaf, `cycle${i} settleRaf 残留（闸门已退役）`)
    assert.ok(!N.settleTimer, `cycle${i} settleTimer 残留（闸门已退役）`)
    assert.equal(N.geomRaf, 0, `cycle${i} geomRaf 泄漏`)
    assert.ok(!N.followRaf, `cycle${i} followRaf 残留（宽度采纳已退役）`)
    assert.equal(N.hideTimer, 0, `cycle${i} hideTimer 泄漏`)
    assert.equal(clock.rafSize(), 0, `cycle${i} rAF 队列未清空`)
    assert.equal(clock.timers.size, 0, `cycle${i} 定时器队列未清空`)
    assert.equal(b.host.resizeObservers.length, roBase, `cycle${i} ResizeObserver 累积`)
    assert.equal(b.host.observers.length, moBase, `cycle${i} MutationObserver 累积`)
    invariants(b, 'leak' + i, defects)
  }
  assert.equal(defects.length, 0, defects.slice(0, 20).join('\n'))
})

/* ── 2. 存储韧性 ─────────────────────────────────────────────────────────── */
test('稳定性：存储不可用/损坏不致命（getItem/setItem 抛错、坏 JSON、NaN/畸形/超大矩形）', () => {
  const scenarios = [
    { name: 'getThrows', opts: { card: true, storageGetThrows: true } },
    { name: 'setThrows', opts: { card: true, storageSetThrows: true } },
    { name: 'badJSON', opts: { card: true, corruptRect: '{not json' } },
    { name: 'nanRect', opts: { card: true, corruptRect: JSON.stringify({ x: NaN, y: 0, w: 600, h: 380 }) } },
    { name: 'wrongShape', opts: { card: true, corruptRect: JSON.stringify({ foo: 'bar' }) } },
    { name: 'hugeRect', opts: { card: true, corruptRect: JSON.stringify({ x: 1e9, y: 1e9, w: 1e9, h: 1e9 }) } },
  ]
  for (const s of scenarios) {
    clock.reset()
    const b = bootStress(s.opts)
    const defects = []
    const N = b.internals.NATIVE
    b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
    clock.advance(4000)
    b.host.switchSession({ card: true, cardWidth: 748, loading: true })
    clock.advance(4000)
    if (N.open) b.internals.setRect({ x: 0, y: 0, w: 600, h: 460 })
    b.chat.close()
    b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
    clock.advance(4000)
    invariants(b, s.name, defects)
    assert.equal(b.host.errors.length, 0, s.name + ' observer 抛错: ' + b.host.errors.join(';'))
    assert.equal(defects.length, 0, s.name + ': ' + defects.join('\n'))
    if (N.paintRect) assert.ok(Number.isFinite(N.paintRect.w) && N.paintRect.w >= 1, s.name + ' 坏宽度 ' + JSON.stringify(N.paintRect))
    b.chat.close()
  }
})

/* ── 3. rAF 饥饿 ─────────────────────────────────────────────────────────── */
test('稳定性：rAF 饥饿（后台页节流）下内容仍全程可见（闸门退役），几何追帧单循环不叠', () => {
  // 首开即载入中：没有 hide 档，内容直接可见
  clock.reset()
  let b = bootStress({ card: true, loading: true })
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  assert.equal(b.host.conv.panel.written.visibility, undefined, '首开不藏')
  clock.advanceTimersOnly(3500) // rAF 永不触发
  assert.equal(b.host.conv.panel.written.visibility, undefined, '饥饿下也不藏（无隐藏档）')
  assert.equal(b.host.conv.panel.attrs[SETTLE_ATTR], undefined, '无 settling 属性')
  assert.ok(clock.rafSize() <= 2, '几何追帧 rAF 单循环不叠: ' + clock.rafSize())
  b.chat.close()
  // 切会话载入中：同样不藏
  clock.reset()
  b = bootStress({ card: true })
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  clock.advance(4000) // 正常落定
  b.host.switchSession({ card: true, cardWidth: 868, loading: true })
  assert.equal(b.host.conv.panel.written.visibility, undefined, '切会话不藏')
  clock.advanceTimersOnly(3500)
  assert.equal(b.host.conv.panel.written.visibility, undefined, '饥饿下切会话仍可见')
  assert.equal(b.host.conv.panel.attrs[SETTLE_ATTR], undefined, '无掩码残留')
  assert.ok(clock.rafSize() <= 2, '几何追帧 rAF 单循环不叠: ' + clock.rafSize())
  b.chat.close()
})

/* ── 4. 测量异常 ─────────────────────────────────────────────────────────── */
test('稳定性：测量异常（卡/座位/主区 0 矩形、getBoundingClientRect 抛错、NaN）不崩溃、不出 NaN 几何', () => {
  const zero = { left: 0, top: 0, width: 0, height: 0 }
  const modes = [
    { name: 'zero-card', apply: (c) => { c.card.getBoundingClientRect = () => zero } },
    { name: 'zero-seat', apply: (c) => { c.seat.getBoundingClientRect = () => zero } },
    { name: 'zero-panel', apply: (c) => { c.panel.getBoundingClientRect = () => zero } },
    { name: 'nan-card', apply: (c) => { c.card.getBoundingClientRect = () => ({ left: 0, top: 0, width: NaN, height: NaN }) } },
    { name: 'nan-panel', apply: (c) => { c.panel.getBoundingClientRect = () => ({ left: NaN, top: NaN, width: NaN, height: NaN }) } },
    { name: 'throw-card', apply: (c) => { c.card.getBoundingClientRect = () => { throw new Error('detached card') } } },
    { name: 'throw-panel', apply: (c) => { c.panel.getBoundingClientRect = () => { throw new Error('detached panel') } } },
  ]
  for (const m of modes) {
    clock.reset()
    const b = bootStress({ card: true })
    b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
    clock.advance(4000)
    m.apply(b.host.conv)
    // 在异常测量下驱动几何重算 / 宿主变更 / 高度偏好，全部不得抛出、不得出 NaN
    b.host.fireResize()
    b.host.mutate()
    clock.frames(3)
    if (b.internals.NATIVE.open) b.internals.setRect({ x: 0, y: 0, w: 600, h: 460 })
    b.host.fireResize()
    clock.frames(2)
    const N = b.internals.NATIVE
    if (N.paintRect) {
      const r = N.paintRect
      assert.ok(Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.w) && Number.isFinite(r.h),
        m.name + ' NaN 几何 ' + JSON.stringify(r))
    }
    assert.equal(b.host.errors.length, 0, m.name + ' observer 抛错: ' + b.host.errors.join(';'))
    b.chat.close()
  }
})

/* ── 5. 极端视口 ─────────────────────────────────────────────────────────── */
test('稳定性：极端视口（0×0 / 1×1 / 5000×3000 / 200×150）开关切不崩溃、几何有限', () => {
  for (const [w, h] of [[0, 0], [1, 1], [5000, 3000], [200, 150]]) {
    clock.reset()
    const b = bootStress({ card: true, width: w, height: h })
    b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
    clock.advance(4000)
    b.host.switchSession({ card: true, cardWidth: 748, loading: true })
    clock.advance(4000)
    b.window.__fire('resize')
    clock.frames(2)
    const N = b.internals.NATIVE
    if (N.paintRect) {
      const r = N.paintRect
      assert.ok(Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.w) && Number.isFinite(r.h), `${w}x${h} NaN 几何`)
      assert.ok(r.w >= 0 && r.h >= 0, `${w}x${h} 负尺寸 ${JSON.stringify(r)}`)
    }
    assert.equal(b.host.errors.length, 0, `${w}x${h} observer 抛错: ` + b.host.errors.join(';'))
    b.chat.close()
  }
})

/* ── 6. 闸门必释放（性质）────────────────────────────────────────────────── */
test('稳定性（性质）：任意操作爆发后推进 3.5s，内容可见、无掩码/锁宽残留、无 settle 泄漏', () => {
  const defects = []
  for (const seed of [11, 23, 37, 51, 68, 84]) {
    clock.reset()
    const b = bootStress({ card: true })
    const rnd = mulberry32(seed)
    const pick = (a) => a[Math.floor(rnd() * a.length)]
    const N = b.internals.NATIVE
    for (let round = 0; round < 30; round += 1) {
      const burst = 1 + Math.floor(rnd() * 6)
      for (let k = 0; k < burst; k += 1) {
        const op = Math.floor(rnd() * 8)
        try {
          if (op === 0) { if (!N.open) b.chat.open({ x: 0, y: 0, w: 600, h: 380 }) }
          else if (op === 1) { if (N.open) b.chat.close() }
          else if (op === 2) b.host.switchSession({ card: rnd() > 0.2, cardWidth: pick(CARD_WIDTHS), loading: rnd() > 0.4 })
          else if (op === 3) { b.host.conv.loading = rnd() > 0.5; b.host.mutate() }
          else if (op === 4) { b.host.conv.hasCard = rnd() > 0.3; b.host.mutate() }
          else if (op === 5) { b.window.__setSize(pick([320, 800, 1440, 2560]), pick([240, 600, 900])); b.window.__fire('resize') }
          else if (op === 6) clock.frames(1 + Math.floor(rnd() * 2))
          else if (op === 7) { if (N.open) b.internals.setRect({ x: 0, y: 0, w: 600, h: pick([300, 460]) }) }
        } catch (e) { defects.push(`[s${seed} r${round}] threw ${String(e && e.message || e)}`) }
      }
      clock.advance(3500)
      if (N.open) {
        if (N.settling) defects.push(`[s${seed} r${round}] 3.5s 后闸门仍卡住`)
        if (b.host.conv.panel.attrs[SETTLE_ATTR] !== undefined) defects.push(`[s${seed} r${round}] 掩码 attr 残留`)
        if (b.host.conv.panel.written[SETTLE_W_VAR] !== undefined) defects.push(`[s${seed} r${round}] 锁宽变量残留`)
        if (b.host.conv.panel.written.visibility === 'hidden') defects.push(`[s${seed} r${round}] 落定后仍藏`)
      } else if (N.settling || N.settleRaf || N.settleTimer) {
        defects.push(`[s${seed} r${round}] 关窗后 settle 泄漏`)
      }
      if (b.host.errors.length) { defects.push(`[s${seed} r${round}] observer 抛错: ` + b.host.errors.join(';')); b.host.errors.length = 0 }
    }
    if (N.open) b.chat.close()
  }
  assert.equal(defects.length, 0, defects.slice(0, 30).join('\n'))
})

/* ── 7. 深 fuzz ──────────────────────────────────────────────────────────── */
test('稳定性深 fuzz：6 种子 × 1000 步随机操作，不变量全程成立、rAF 不叠、无泄漏', () => {
  const defects = []
  let maxRaf = 0
  for (const seed of [2, 13, 29, 47, 71, 99]) {
    clock.reset()
    const b = bootStress({ card: true })
    const rnd = mulberry32(seed)
    const pick = (a) => a[Math.floor(rnd() * a.length)]
    const N = b.internals.NATIVE
    let setThrows = false
    const origSet = b.storage.setItem.bind(b.storage)
    for (let step = 0; step < 1000; step += 1) {
      const op = Math.floor(rnd() * 18)
      try {
        if (op === 0) { if (!N.open) b.chat.open({ x: 100, y: 80, w: 600, h: 380 }) }
        else if (op === 1) { if (N.open) b.chat.close() }
        else if (op === 2) { if (N.open) b.internals.setRect({ x: 100, y: 80, w: 600, h: pick([300, 380, 460, 520]) }) }
        else if (op === 3) b.chat.toggle()
        else if (op === 4) b.host.switchSession({ card: rnd() > 0.2, cardWidth: pick(CARD_WIDTHS), loading: rnd() > 0.5 })
        else if (op === 5) { b.host.conv.hasCard = rnd() > 0.3; b.host.mutate(); b.host.fireResize() } /* 卡挂上/脱挂 = 尺寸变化 → ResizeObserver 通知（真浏览器必发） */
        else if (op === 6) { b.host.conv.loading = rnd() > 0.5; b.host.mutate() }
        else if (op === 7) { b.host.conv.cardBox.width = pick(CARD_WIDTHS); b.host.mutate(); b.host.fireResize() }
        else if (op === 8) { b.window.__setSize(pick([320, 800, 1440, 2560]), pick([240, 600, 900, 1400])); b.window.__fire('resize') }
        else if (op === 9) b.host.fireResize() /* 闸门退役：原 beginNativeSettle 改为几何追帧触发 */
        else if (op === 10) clock.frames(1 + Math.floor(rnd() * 3))
        else if (op === 11) clock.advance(3100)
        else if (op === 12) { b.host.conv.panel.setAttribute('style', 'color:red'); b.host.mutate() }
        else if (op === 13) b.ui.swap()
        else if (op === 14) { setThrows = !setThrows; b.storage.setItem = setThrows ? () => { throw new Error('QuotaExceededError') } : origSet }
        else if (op === 15) { if (N.open) b.internals.setRect({ x: 0, y: 0, w: 600, h: pick([300, 520]) }) }
        else if (op === 16) { if (N.open) b.chat.open({ x: 0, y: 0, w: 600, h: 380 }) } /* 固定存在：已开再 open 只收高度 */
        else if (op === 17) { b.chat.toggle(); b.chat.toggle() }
      } catch (e) { defects.push(`[s${seed} step${step} op${op}] threw: ${String(e && e.message || e)}`) }
      emulateLock(b)
      maxRaf = Math.max(maxRaf, clock.rafSize())
      invariants(b, `s${seed} step${step} op${op}`, defects)
      if (defects.length > 40) break
    }
    clock.advance(4000)
    emulateLock(b)
    invariants(b, `s${seed} final`, defects)
    if (N.open) b.chat.close()
    invariants(b, `s${seed} closed`, defects)
    b.storage.setItem = origSet
  }
  assert.equal(defects.length, 0, '深 fuzz 缺陷:\n' + defects.slice(0, 40).join('\n'))
  assert.ok(maxRaf <= 2, 'rAF 循环叠加: ' + maxRaf)
})

/* ── 8. 持久化不变量 ─────────────────────────────────────────────────────── */
test('稳定性：落盘宽始终=全出血列宽（闸门退役，首开即落盘、无宽瞬态）', () => {
  clock.reset()
  const b = bootStress({ card: true, loading: true })
  const N = b.internals.NATIVE
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  const colW = seatMetrics().width
  const atOpen = JSON.parse(b.storage.getItem(NATIVE_KEY))
  assert.ok(atOpen && Number.isFinite(atOpen.w), '首开即落盘（无 hide 闸门）')
  assert.equal(atOpen.w, colW, '首开落盘宽=列宽')
  b.host.conv.loading = false
  clock.advance(4000)
  const after = JSON.parse(b.storage.getItem(NATIVE_KEY))
  assert.ok(after && Number.isFinite(after.w), '落定后应落盘')
  assert.equal(after.w, colW, '落盘宽=列宽')
  for (let i = 0; i < 20; i += 1) {
    b.host.switchSession({ card: true, cardWidth: CARD_WIDTHS[i % CARD_WIDTHS.length], loading: true })
    const mid = b.storage.getItem(NATIVE_KEY)
    if (mid) assert.equal(JSON.parse(mid).w, colW, `切会话第${i}次落盘宽瞬态`)
    clock.advance(4000)
    assert.equal(JSON.parse(b.storage.getItem(NATIVE_KEY)).w, colW, '落定后落盘宽=列宽')
  }
  b.chat.close()
})
