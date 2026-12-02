/**
 * 压力 / 极端测试：会话副窗状态机在「快速切会话、重挂载风暴、resize 风暴、收展 / 关开风暴、
 * 载入竞态、卡宽抖动、超小视口、多份面板」下是否仍然稳定。
 *
 * 假宿主骨架（会记账的 MutationObserver + 虚拟时钟 + 可换会话面板 + 不变量）统一在
 * ./_host.mjs（单一真源，stability.test.mjs 共用同一份）。每一步操作后都跑一遍不变量
 * （chrome 可见性、掩码 / 锁宽变量、定时器泄漏、壳与面板同源、几何夹在视口内、rAF 不叠循环）。
 * 任何一条违反都记为缺陷并让测试失败。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clock, bootStress, invariants, emulateLock, mulberry32, CARD_WIDTHS,
  SETTLE_ATTR, SETTLE_W_VAR, seatMetrics,
} from './_host.mjs'

test('压力 fuzz：随机操作序列下状态机不变量全程成立（3 种子 × 400 步）', () => {
  const defects = []
  let maxRaf = 0
  for (const seed of [1, 7, 42]) {
    clock.reset()
    const b = bootStress({ card: true })
    const rnd = mulberry32(seed)
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
    for (let step = 0; step < 400; step += 1) {
      const N = b.internals.NATIVE
      const op = Math.floor(rnd() * 14)
      try {
        if (op === 0) { if (!N.open) b.chat.open({ x: 100, y: 80, w: 600, h: 380 }) }
        else if (op === 1) { if (N.open) b.chat.close() }
        else if (op === 2) { if (N.open) b.internals.setRect({ x: 100, y: 80, w: 600, h: pick([300, 380, 460, 520]) }) } /* 单形态：递新高度偏好，走真实 setRect 路径 */
        else if (op === 3) { b.chat.toggle() } /* 单形态：开/关副窗（收起/展开已删，toggle 仍在） */
        else if (op === 4) { b.host.switchSession({ card: rnd() > 0.2, cardWidth: pick(CARD_WIDTHS), loading: rnd() > 0.5 }) }
        else if (op === 5) { b.host.conv.hasCard = rnd() > 0.3; b.host.mutate() }
        else if (op === 6) { b.host.conv.loading = rnd() > 0.5; b.host.mutate() }
        else if (op === 7) { b.host.conv.cardBox.width = pick(CARD_WIDTHS); b.host.mutate(); b.host.fireResize() }
        else if (op === 8) { b.window.__setSize(pick([320, 800, 1440, 2560]), pick([240, 600, 900, 1400])); b.window.__fire('resize') }
        else if (op === 9) { b.host.fireResize() } /* 闸门退役：原 beginNativeSettle 改为几何追帧触发 */
        else if (op === 10) { clock.frames(1 + Math.floor(rnd() * 3)) }
        else if (op === 11) { clock.advance(3100) }
        else if (op === 12) { b.host.conv.panel.setAttribute('style', 'color:red'); b.host.mutate() }
        else if (op === 13) { b.ui.swap() } /* 单形态同步：幂等，钉不成副窗也不翻形态 */
      } catch (e) {
        defects.push(`[seed${seed} step${step} op${op}] threw: ${String(e && e.message || e)}`)
      }
      emulateLock(b)
      maxRaf = Math.max(maxRaf, clock.rafSize())
      invariants(b, `seed${seed} step${step} op${op}`, defects)
      if (defects.length > 40) break
    }
    /* 收尾：推进到几何追帧落定，再查一次 */
    clock.advance(4000)
    emulateLock(b)
    invariants(b, `seed${seed} final`, defects)
    if (b.internals.NATIVE.open) b.chat.close()
    invariants(b, `seed${seed} closed`, defects)
  }
  assert.equal(defects.length, 0, '压力 fuzz 发现缺陷:\n' + defects.slice(0, 40).join('\n'))
  assert.ok(maxRaf <= 2, 'rAF 循环叠加: ' + maxRaf)
})

test('极端：载入中连续快切 50 次，chrome 全程不藏、收尾几何正确、无掩码残留', () => {
  clock.reset()
  const b = bootStress({ card: true })
  const defects = []
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  clock.advance(4000) // 首开几何追帧落定
  emulateLock(b)
  assert.equal(b.internals.NATIVE.paintRect.w, seatMetrics().width, '首开全出血=列宽')
  let chromeHidden = 0
  for (let i = 0; i < 50; i += 1) {
    b.host.switchSession({ card: true, cardWidth: CARD_WIDTHS[i % CARD_WIDTHS.length], loading: true })
    emulateLock(b)
    if (b.host.conv.panel.written.visibility === 'hidden') chromeHidden += 1
    invariants(b, 'rapid' + i, defects)
    clock.frames(1) // 只推进一帧就再切，制造「永远在载入」的竞态
    emulateLock(b)
    invariants(b, 'rapid-frame' + i, defects)
  }
  // 最后一次切到已加载完的会话，推进到落定
  b.host.switchSession({ card: true, cardWidth: 672, loading: false })
  clock.advance(4000)
  emulateLock(b)
  invariants(b, 'rapid-final', defects)
  const N = b.internals.NATIVE
  assert.equal(b.host.conv.panel.written.visibility, undefined, '收尾内容可见（闸门退役）')
  assert.equal(N.paintRect.w, seatMetrics().width, '收尾全出血=列宽：切会话宽度固定，不跟每会话卡宽')
  assert.equal(b.host.conv.panel.attrs[SETTLE_ATTR], undefined, '无掩码残留')
  assert.equal(chromeHidden, 0, '快切期间 chrome 被藏次数（闪烁）')
  assert.equal(defects.length, 0, defects.slice(0, 20).join('\n'))
})

test('极端：首开/切会话全程内容可见（闸门退役），几何全出血不露宽框', () => {
  clock.reset()
  const b = bootStress({ card: true, loading: true })
  const defects = []
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  assert.equal(b.host.conv.panel.written.visibility, undefined, '首开不藏：原生 loading 直接可见')
  b.host.switchSession({ card: true, cardWidth: 1197, loading: true })
  emulateLock(b)
  invariants(b, 'hide-switch', defects)
  assert.equal(b.host.conv.panel.written.visibility, undefined, '切会话也不藏')
  assert.equal(b.host.conv.panel.attrs[SETTLE_ATTR], undefined, '无 settling 属性残留')
  b.host.conv.loading = false
  clock.advance(4000)
  emulateLock(b)
  invariants(b, 'hide-ready', defects)
  assert.equal(b.internals.NATIVE.paintRect.w, seatMetrics().width, '落定全出血=列宽')
  b.host.switchSession({ card: true, cardWidth: 748, loading: true })
  emulateLock(b)
  invariants(b, 'mask-switch', defects)
  assert.equal(b.host.conv.panel.written.visibility, undefined, '再切仍可见')
  assert.equal(defects.length, 0, defects.join('\n'))
})

test('极端：切会话载入中 resize 风暴 30 次，几何始终夹在视口内、全出血宽不丢', () => {
  clock.reset()
  const b = bootStress({ card: true })
  const defects = []
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  clock.advance(4000)
  b.host.switchSession({ card: true, cardWidth: 868, loading: true })
  emulateLock(b)
  const lockW = seatMetrics().width
  for (let i = 0; i < 30; i += 1) {
    const w = [320, 480, 900, 1440, 2560][i % 5]
    const h = [240, 400, 700, 900, 1400][i % 5]
    b.window.__setSize(w, h)
    b.window.__fire('resize')
    emulateLock(b)
    invariants(b, 'resize' + i, defects)
    const r = b.internals.NATIVE.paintRect
    if (r) {
      assert.ok(r.x + r.w <= w + 1, `resize 后越界 ${r.x + r.w} > ${w}`)
      assert.ok(r.w >= 1 && r.h >= 1, '退化矩形')
      assert.equal(r.w, Math.min(lockW, w - r.x), '全出血宽=min(列宽, 视口-左)')
    }
    assert.equal(b.host.conv.panel.written.visibility, undefined, 'resize 中内容可见（闸门退役）')
  }
  clock.advance(4000)
  emulateLock(b)
  invariants(b, 'resize-final', defects)
  assert.equal(defects.length, 0, defects.slice(0, 20).join('\n'))
})

test('极端：载入中关开风暴 30 轮（close no-op），无定时器泄漏、重开仍全出血', () => {
  clock.reset()
  const b = bootStress({ card: true })
  const defects = []
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  clock.advance(4000)
  for (let i = 0; i < 30; i += 1) {
    b.host.switchSession({ card: true, cardWidth: 868, loading: true })
    emulateLock(b)
    if (i % 2 === 0) { b.chat.close(); b.chat.open({ x: 0, y: 0, w: 600, h: 380 }) } else { b.chat.close(); b.chat.open({ x: 0, y: 0, w: 600, h: 460 }) }
    emulateLock(b)
    invariants(b, 'storm' + i, defects)
    clock.frames(1)
    emulateLock(b)
    invariants(b, 'storm-frame' + i, defects)
  }
  clock.advance(4000)
  emulateLock(b)
  invariants(b, 'storm-final', defects)
  const N = b.internals.NATIVE
  assert.equal(N.geomRaf, 0, 'rAF 泄漏')
  assert.ok(!N.settleTimer, 'timer 泄漏')
  assert.equal(N.open, true, 'PERMANENT：关开风暴后仍固定存在')
  assert.equal(N.paintRect.w, seatMetrics().width, '全出血宽跨关开保留')
  assert.equal(defects.length, 0, defects.slice(0, 20).join('\n'))
})

test('极端：卡一直没渲染也永不藏（闸门退役）；卡出现后几何追帧落定到列宽', () => {
  clock.reset()
  const b = bootStress({ card: false, loading: true })
  const defects = []
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  assert.equal(b.host.conv.panel.written.visibility, undefined, '无卡也不藏：原生占位直接可见')
  clock.advance(2900)
  assert.equal(b.host.conv.panel.written.visibility, undefined, '2.9s 仍可见')
  clock.advance(300)
  assert.equal(b.host.conv.panel.written.visibility, undefined, '3.2s 仍可见（无兜底隐藏档）')
  invariants(b, 'fallback', defects)
  b.host.conv.hasCard = true
  b.host.conv.loading = false
  b.host.conv.cardBox.width = 672
  b.host.fireResize()
  clock.advance(100)
  emulateLock(b)
  invariants(b, 'fallback-ready', defects)
  assert.equal(b.internals.NATIVE.paintRect.w, seatMetrics().width, '卡出现后落定到列宽（全出血，不跟卡）')
  assert.equal(defects.length, 0, defects.join('\n'))
})

test('极端：observer 风暴 200 次（含样式重写），rAF 不叠、通知有界、不抛错', () => {
  clock.reset()
  const b = bootStress({ card: true })
  const defects = []
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  clock.advance(4000)
  let notifies = 0
  const un = b.internals.nativeSubscribe(() => { notifies += 1 })
  for (let i = 0; i < 200; i += 1) {
    if (i % 3 === 0) b.host.conv.panel.setAttribute('style', 'color:rgb(' + (i % 255) + ',0,0)')
    b.host.mutate()
    clock.frames(1)
    invariants(b, 'obs' + i, defects)
  }
  un()
  assert.ok(clock.rafSize() <= 2, 'observer 风暴后 rAF 叠加: ' + clock.rafSize())
  assert.ok(notifies < 2000, '通知风暴: ' + notifies)
  assert.equal(b.host.errors.length, 0, 'observer 抛错: ' + b.host.errors.join(';'))
  assert.equal(defects.length, 0, defects.slice(0, 20).join('\n'))
})

test('极端：多份面板（隐藏旧副本 + 可见新副本）反复横跳，钉的始终是可见最大那份', () => {
  clock.reset()
  const b = bootStress({ card: true })
  const defects = []
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  clock.advance(4000)
  for (let i = 0; i < 20; i += 1) {
    const c = b.host.switchSession({ card: true, cardWidth: CARD_WIDTHS[i % CARD_WIDTHS.length], loading: i % 2 === 0 })
    emulateLock(b)
    invariants(b, 'multi' + i, defects)
    assert.equal(b.internals.NATIVE.el, c.panel, '应钉在新挂的可见面板上')
    clock.frames(2)
    emulateLock(b)
    invariants(b, 'multi-frame' + i, defects)
  }
  clock.advance(4000)
  emulateLock(b)
  invariants(b, 'multi-final', defects)
  assert.equal(defects.length, 0, defects.slice(0, 20).join('\n'))
})

test('极端：超小视口 320×240 下开 / 切 / resize，几何不退化不越界', () => {
  clock.reset()
  const b = bootStress({ card: true, width: 320, height: 240 })
  const defects = []
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  clock.advance(4000)
  emulateLock(b)
  invariants(b, 'tiny-open', defects)
  for (let i = 0; i < 10; i += 1) {
    b.host.switchSession({ card: true, cardWidth: 300, loading: i % 2 === 0 })
    emulateLock(b)
    invariants(b, 'tiny' + i, defects)
    clock.frames(1)
  }
  clock.advance(4000)
  emulateLock(b)
  invariants(b, 'tiny-final', defects)
  const r = b.internals.NATIVE.paintRect
  if (r) {
    assert.ok(r.w >= 1 && r.h >= 1, '超小视口退化矩形')
    assert.ok(r.x + r.w <= 321, '超小视口越界')
  }
  assert.equal(defects.length, 0, defects.slice(0, 20).join('\n'))
})

test('极端：载入期卡宽抖动（宽→窄→宽），全出血窗宽不跟卡；落定后仍=列宽', () => {
  clock.reset()
  const b = bootStress({ card: true })
  const defects = []
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  clock.advance(4000)
  const lockW = seatMetrics().width
  b.host.switchSession({ card: true, cardWidth: 1197, loading: true })
  emulateLock(b)
  const widths = []
  for (const w of [1197, 500, 1197, 672, 900]) {
    // 全出血：窗宽=列宽，卡宽抖动不应改变渲染宽
    b.host.conv.cardBox.width = w
    b.host.mutate()
    b.host.fireResize()
    emulateLock(b)
    widths.push(b.internals.NATIVE.paintRect ? b.internals.NATIVE.paintRect.w : null)
    invariants(b, 'jitter' + w, defects)
    clock.frames(1)
    emulateLock(b)
  }
  for (const w of widths) assert.equal(w, lockW, '载入期几何随卡宽抖动（全出血应恒=列宽）')
  b.host.conv.loading = false
  b.host.conv.cardBox.width = 672
  clock.advance(4000)
  emulateLock(b)
  invariants(b, 'jitter-final', defects)
  assert.equal(b.internals.NATIVE.paintRect.w, lockW, '落定后窗宽仍=列宽：切会话宽度固定，不跟最终卡宽')
  assert.equal(defects.length, 0, defects.slice(0, 20).join('\n'))
})

test('同节点切会话（根节点不换、正文转 loading）：内容全程可见，窗宽全程=列宽', () => {
  clock.reset()
  const b = bootStress({ card: true })
  const defects = []
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  clock.advance(4000)
  const N = b.internals.NATIVE
  const lockW = seatMetrics().width
  assert.ok(lockW > 0, '首开全出血=列宽')
  // 同一面板根节点：React 保留根、只把正文换成 loading 占位（不走重钉分支）
  b.host.conv.loading = true
  b.host.mutate()
  assert.equal(b.host.conv.panel.written.visibility, undefined, '同节点 loading 不藏内容（闸门退役）')
  assert.equal(b.host.conv.panel.attrs[SETTLE_ATTR], undefined, '无 settling 属性')
  assert.equal(N.paintRect.w, lockW, '载入期窗宽=列宽')
  invariants(b, 'same-node-mask', defects)
  // 载入期卡宽瞬态偏宽，窗宽不跟
  b.host.conv.cardBox.width = 1197
  b.host.mutate()
  b.host.fireResize()
  clock.frames(2)
  assert.equal(N.paintRect.w, lockW, '载入期宽瞬态不牵动窗宽')
  // 载入完：这一会话卡宽不同也不采纳，窗宽仍固定
  b.host.conv.loading = false
  b.host.conv.cardBox.width = 672
  clock.advance(4000)
  invariants(b, 'same-node-final', defects)
  assert.equal(b.host.conv.panel.written.visibility, undefined, '落定后内容可见')
  assert.equal(N.paintRect.w, lockW, '落定后窗宽仍=列宽，不跟这一会话的卡宽')
  assert.equal(defects.length, 0, defects.slice(0, 20).join('\n'))
})

test('空闲期卡宽单独变化（改内容宽、非切会话）：全出血窗宽不跟卡，始终 = 列宽', () => {
  clock.reset()
  const b = bootStress({ card: true })
  const defects = []
  b.chat.open({ x: 0, y: 0, w: 600, h: 380 })
  clock.advance(4000)
  const N = b.internals.NATIVE
  assert.equal(N.paintRect.w, seatMetrics().width, '首开全出血=列宽')
  // 没有切会话、没有 window resize：只是卡自己变宽（内容宽设置改了）
  b.host.conv.cardBox.width = 700
  b.host.fireResize() // 卡 ResizeObserver → 几何重算
  clock.frames(12) // 足够让几何追帧跑完
  invariants(b, 'idle-adopt', defects)
  assert.equal(N.paintRect.w, seatMetrics().width, '全出血：卡变宽窗不跟，宽始终 = 列宽')
  assert.equal(defects.length, 0, defects.slice(0, 20).join('\n'))
})