/**
 * 侧栏内嵌 soak / 稳定性：副窗+输入框钉进左侧栏底部后，新增的行为面必须像远程组件一样
 * 自然、流畅、可自愈——折叠/展开、列宽拖拽、底行高变化、预留 padding 的加与还、
 * lost→恢复重采纳、收敛无环、无累积泄漏。现有 stress/stability 覆盖的是旧主区几何，
 * 这里只补侧栏这一层，共用 _host 同一副假 DOM 与时钟（不另写骨架）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  bootStress, invariants, mulberry32, sidebarState, sidebarMetrics, seatMetrics,
  NATIVE_KEY, CHAT_WINDOW_ATTR, PEEK_ATTR, CARD_WIDTHS,
} from './_host.mjs'

const LOST = 'data-capyclaw-sidebar-lost'

/* 侧栏专属不变量：与生产 composerBox/reserveSidebarSpace 同源期望。 */
function checkSidebar(b, tag, defects) {
  const push = (m) => defects.push(`[${tag}] ${m}`)
  const N = b.internals.NATIVE
  const panel = b.host.conv.panel
  const pinned = N.el || panel
  const sc = b.host.sidebar.scroller
  const pad = sc.written['padding-bottom']
  const m = sidebarMetrics()
  const sm = seatMetrics()
  if (!N.open) {
    if (pad !== undefined) push('closed but sidebar padding left')
    if (N.spaceEl) push('closed but spaceEl left')
    return
  }
  if (N.sidebarLost) {
    if (pad !== undefined) push('lost but sidebar padding left')
    if (pinned.attrs[LOST] === undefined) push('lost but attr missing')
    if (b.frameHtml() !== '') push('lost but shell drawn')
    return
  }
  if (pinned.attrs[LOST] !== undefined) push('not lost but attr left')
  /* 座位必须落在列内。 */
  if (sm.left < m.col.left - 0.5 || sm.left + sm.width > m.col.width + 1) push('seat outside column')
  /* 预留 padding 与生产 reserveSidebarSpace 同源：用它那一拍的停泊位 dockRect。 */
  const r = N.dockRect || N.paintRect
  if (r) {
    if (r.x < m.col.left - 0.5) push('dock left of column')
    if (r.x + r.w > m.col.width + 1) push('dock wider than column')
    if (r.y < m.col.top - 0.5) push('dock above column top')
    /* 有地方才要求副窗底边在座位顶之上（极小视口放不下时允许挤）。 */
    const topLimit = m.col.top + 8
    if (sm.top - 8 - topLimit >= 120 && r.y + r.h > sm.top + 1) push('dock overlaps seat')
    const occupiedTop = Math.min(r.y, sm.top)
    const expect = Math.max(0, Math.round(m.foot.top - occupiedTop))
    /* padding 是「加了预留、且量级正确」的稳定性性质，不逐拍像素相等：
     * reserve 与 paint 发生在不同 tick，闸门/拖列宽瞬态里两者可差一拍。
     * 下界=至少预留座位（foot.top-seatTop），上界=不超过整列（foot.top）。 */
    const lo = Math.max(0, Math.round(m.foot.top - sm.top))
    const hi = Math.round(m.foot.top)
    const got = parseInt(pad, 10)
    if (pad === undefined || !Number.isFinite(got) || got < lo - 1 || got > hi + 1) push(`sidebar padding ${pad} outside [${lo},${hi}] (expect~${expect})`)
  }
}

function both(b, tag, defects) { invariants(b, tag, defects, { skipMaskGeom: true }); checkSidebar(b, tag, defects) }

test('侧栏 soak：折叠/展开 120 轮，lost 藏得干净、展开自愈、预留加还、无泄漏', () => {
  const b = bootStress()
  const defects = []
  b.ui.swap()
  b.clock.frames(40)
  const N = b.internals.NATIVE
  const roBase = b.host.resizeObservers.length
  for (let i = 0; i < 120; i += 1) {
    sidebarState.collapsed = true
    b.host.fireResize(); b.host.mutate(); b.clock.frames(2)
    assert.equal(N.sidebarLost, true, '折叠应判 lost')
    both(b, 'collapse', defects)
    sidebarState.collapsed = false
    b.host.fireResize(); b.host.mutate(); b.clock.frames(6)
    assert.equal(N.sidebarLost, false, '展开应自愈')
    assert.equal(N.open, true)
    both(b, 'expand', defects)
  }
  /* 固定存在：close 是 no-op——窗保持开、observer 常驻；泄漏性质=相对基线不累积。 */
  b.chat.close()
  b.clock.frames(4)
  assert.equal(N.open, true, 'close no-op 窗仍开')
  both(b, 'permanent', defects)
  assert.equal(b.host.resizeObservers.length, roBase, 'close 后 RO 不累积')
  assert.deepEqual(defects, [])
})

test('侧栏 soak：列宽拖拽 300 次随机宽，几何跟列、座位/副窗不越列、padding 同源', () => {
  const b = bootStress()
  const defects = []
  b.ui.swap(); b.clock.frames(40)
  const rnd = mulberry32(20261118)
  for (let i = 0; i < 300; i += 1) {
    sidebarState.width = 240 + Math.floor(rnd() * 960)
    b.host.fireResize(); b.host.mutate(); b.clock.frames(3)
    both(b, 'drag', defects)
  }
  assert.deepEqual(defects, [])
})

test('侧栏 soak：底行高 0/40/48/64/96 循环，底行高0≠侧栏不在（不判 lost）、几何随底锚落定', () => {
  const b = bootStress()
  const defects = []
  b.ui.swap(); b.clock.frames(40)
  const N = b.internals.NATIVE
  const heights = [48, 40, 64, 96, 0, 48, 0, 64]
  for (let round = 0; round < 25; round += 1) {
    for (const h of heights) {
      sidebarState.footH = h
      b.host.fireResize(); b.host.mutate(); b.clock.frames(3)
      assert.equal(N.sidebarLost, false, `footH=${h} 底行高0/变化都不应判 lost（lost 只看列在不在）`)
      both(b, 'foot', defects)
    }
  }
  assert.deepEqual(defects, [])
})

test('侧栏 soak：预留 padding 开→有、关→还、折叠→还、展开→回，空间不泄漏', () => {
  const b = bootStress()
  const sc = b.host.sidebar.scroller
  const N = b.internals.NATIVE
  b.ui.swap(); b.clock.frames(40)
  assert.ok(sc.written['padding-bottom'], '开着应预留')
  const openPad = sc.written['padding-bottom']
  /* 固定存在：close 是 no-op——预留不还原（没有 stowed 语义）；restore 同值。 */
  b.chat.close(); b.clock.frames(4)
  assert.equal(N.open, true, 'close no-op 窗仍开')
  assert.equal(sc.written['padding-bottom'], openPad, 'close 不还原预留（固定存在）')
  b.chat.restore(); b.clock.frames(40)
  assert.equal(sc.written['padding-bottom'], openPad, 'restore 后预留同值')
  sidebarState.collapsed = true; b.host.fireResize(); b.clock.frames(2)
  assert.equal(sc.written['padding-bottom'], undefined, '折叠应还原')
  sidebarState.collapsed = false; b.host.fireResize(); b.clock.frames(6)
  assert.equal(sc.written['padding-bottom'], openPad, '展开预留回同值')
})

test('侧栏 soak（收敛/无环）：落定后 100 次空 observer 风暴，通知与画面零增长、rAF 不叠', () => {
  const b = bootStress()
  b.ui.swap(); b.clock.frames(40)
  let notifies = 0
  b.internals.nativeSubscribe(() => { notifies += 1 })
  const before = notifies
  const rect0 = JSON.stringify(b.internals.NATIVE.paintRect)
  for (let i = 0; i < 100; i += 1) { b.host.mutate(); b.host.fireResize(); b.clock.frames(1) }
  assert.equal(notifies, before, '无外部变化不该再发通知（不成环）')
  assert.equal(JSON.stringify(b.internals.NATIVE.paintRect), rect0, '画面矩形不抖')
  assert.ok(b.clock.rafSize() <= 2, 'rAF 不叠')
})

test('侧栏 soak：折叠期间改视口/列宽，展开后按新尺寸重采纳（不拿旧几何）', () => {
  const b = bootStress()
  const defects = []
  b.ui.swap(); b.clock.frames(40)
  sidebarState.collapsed = true; b.host.fireResize(); b.clock.frames(2)
  b.window.__setSize(1000, 700); sidebarState.width = 500
  b.host.fireResize(); b.clock.frames(2)
  sidebarState.collapsed = false; b.host.fireResize(); b.host.mutate(); b.clock.frames(8)
  const N = b.internals.NATIVE
  assert.equal(N.sidebarLost, false)
  const sm = seatMetrics()
  assert.equal(N.paintRect.w, sm.width, '展开后全出血=新列宽（不拿旧几何）')
  assert.ok(N.paintRect.x + N.paintRect.w <= sm.left + sm.width + 1, '不越新座位')
  both(b, 'readopt', defects)
  assert.deepEqual(defects, [])
})

test('侧栏 soak：切会话×折叠×resize 交叉 fuzz（3 种子×500 步）不变量全程成立', () => {
  for (const seed of [1, 7, 42]) {
    const b = bootStress()
    const defects = []
    b.ui.swap(); b.clock.frames(40)
    const rnd = mulberry32(seed)
    const pick = (a) => a[Math.floor(rnd() * a.length)]
    for (let i = 0; i < 500; i += 1) {
      const op = Math.floor(rnd() * 6)
      if (op === 0) b.host.switchSession({ cardWidth: pick(CARD_WIDTHS) })
      else if (op === 1) { sidebarState.collapsed = !sidebarState.collapsed }
      else if (op === 2) { sidebarState.width = 240 + Math.floor(rnd() * 960) }
      else if (op === 3) { sidebarState.footH = pick([0, 40, 48, 64]) }
      else if (op === 4) { b.window.__setSize(320 + Math.floor(rnd() * 1200), 240 + Math.floor(rnd() * 700)) }
      else b.host.mutate()
      b.host.fireResize(); b.clock.frames(2)
      both(b, `x${seed}-${i}`, defects)
      if (defects.length) break
    }
    assert.deepEqual(defects, [], `seed ${seed}`)
  }
})

test('侧栏 soak：开关风暴×折叠交叉 150 轮，无定时器/observer/预留泄漏（固定存在：close no-op）', () => {
  const b = bootStress()
  const defects = []
  const rnd = mulberry32(99)
  const roBase = b.host.resizeObservers.length
  for (let i = 0; i < 150; i += 1) {
    if (rnd() < 0.5) { b.chat.restore(); b.clock.frames(6) } else { b.chat.close(); b.clock.frames(2) }
    if (rnd() < 0.4) { sidebarState.collapsed = !sidebarState.collapsed; b.host.fireResize(); b.clock.frames(2) }
    both(b, `oc-${i}`, defects)
  }
  /* 固定存在：close no-op，observer 常驻；泄漏=相对基线累积。rAF 落定归零。 */
  b.chat.close(); b.clock.frames(4)
  assert.equal(b.internals.NATIVE.open, true, 'close no-op 窗仍开')
  assert.equal(b.host.resizeObservers.length, roBase, 'RO 不累积')
  assert.equal(b.clock.rafSize(), 0)
  both(b, 'final', defects)
  assert.deepEqual(defects, [])
})

test('侧栏 soak：折叠 lost 优先、展开后面板常显无 peek 属性（peek 已退役）', () => {
  const b = bootStress()
  b.ui.swap(); b.clock.frames(40)
  const N = b.internals.NATIVE
  sidebarState.collapsed = true; b.host.fireResize(); b.clock.frames(2)
  b.host.setFocus(b.host.conv.card); b.host.fireDoc('focusin', { target: b.host.conv.card })
  b.clock.advance(1)
  assert.equal(b.frameHtml(), '', '折叠时即使聚焦也不画壳（lost 优先）')
  assert.notEqual(b.host.conv.panel.attrs[LOST], undefined, 'lost 标记在')
  sidebarState.collapsed = false; b.host.fireResize(); b.host.mutate(); b.clock.frames(6)
  b.host.setFocus(b.host.conv.card); b.host.fireDoc('focusin', { target: b.host.conv.card })
  b.clock.advance(1)
  assert.equal(N.awake, undefined, 'peek 退役：awake 字段已删，聚焦不再翻转状态')
  assert.equal(b.host.conv.panel.attrs[PEEK_ATTR], undefined, '无 peek 属性（永不 off）')
  assert.notEqual(b.host.conv.panel.written.visibility, 'hidden', '展开后面板常显')
})

test('侧栏 soak：舞台契约×折叠——固定存在：空舞台不释放、预留保持，有舞台重钉不丢高度偏好', () => {
  const b = bootStress()
  const defects = []
  b.ui.swap(); b.clock.frames(40)
  const N = b.internals.NATIVE
  const h0 = N.rect.h
  const pad0 = b.host.sidebar.scroller.written['padding-bottom']
  b.internals.applyStage({ topId: null, rect: null, count: 0, sid: null })
  b.clock.frames(4)
  assert.equal(N.open, true, '空舞台不释放（固定存在）')
  assert.equal(b.host.sidebar.scroller.written['padding-bottom'], pad0, '空舞台预留保持')
  b.ui.swap(); b.clock.frames(40)
  assert.equal(N.rect.h, h0, '重钉不丢高度偏好')
  both(b, 'stage', defects)
  assert.deepEqual(defects, [])
})

test('侧栏 soak：落盘宽=全出血列宽；折叠期间不落瞬态', () => {
  const b = bootStress()
  b.ui.swap(); b.clock.frames(40)
  const colW = seatMetrics().width
  const stored = () => JSON.parse(b.storage.getItem(NATIVE_KEY) || 'null')
  assert.equal(stored().w, colW, '落盘宽=列宽')
  sidebarState.collapsed = true; b.host.fireResize(); b.clock.frames(2)
  assert.equal(stored().w, colW, '折叠不改落盘宽')
  sidebarState.collapsed = false; b.host.fireResize(); b.clock.frames(6)
  assert.equal(stored().w, colW)
})

test('侧栏 soak：热更残留（chat-window + lost 标记）被 healStalePin 清掉', () => {
  const stalePanel = { attrs: { [CHAT_WINDOW_ATTR]: '', [LOST]: '' }, written: {}, removeAttribute(n) { delete this.attrs[n] }, getAttribute(n) { return this.attrs[n] ?? null }, style: { setProperty() {}, removeProperty() {} }, querySelector: () => null, getBoundingClientRect: () => ({ width: 0, height: 0 }) }
  const b = bootStress({ stale: [stalePanel] })
  b.internals.healStalePin()
  assert.equal(stalePanel.attrs[CHAT_WINDOW_ATTR], undefined, '旧钉摘掉')
  assert.equal(stalePanel.attrs[LOST], undefined, '旧 lost 摘掉')
})

test('侧栏 soak：col/foot 测量抛错/NaN → 判 lost 不崩溃、不出 NaN 几何', () => {
  const b = bootStress()
  const defects = []
  b.ui.swap(); b.clock.frames(40)
  const col = b.host.sidebar.col
  const foot = b.host.sidebar.foot
  const goodCol = col.getBoundingClientRect
  const goodFoot = foot.getBoundingClientRect
  col.getBoundingClientRect = () => { throw new Error('detach') }
  b.host.fireResize(); b.clock.frames(2)
  assert.equal(b.internals.NATIVE.sidebarLost, true, '测量抛错判 lost')
  both(b, 'throw', defects)
  col.getBoundingClientRect = goodCol
  foot.getBoundingClientRect = () => ({ left: 0, top: NaN, width: NaN, height: NaN })
  b.host.fireResize(); b.clock.frames(2)
  assert.equal(b.internals.NATIVE.sidebarLost, true, 'NaN 判 lost')
  both(b, 'nan', defects)
  foot.getBoundingClientRect = goodFoot
  b.host.fireResize(); b.clock.frames(6)
  assert.equal(b.internals.NATIVE.sidebarLost, false, '恢复自愈')
  both(b, 'recover', defects)
  assert.deepEqual(defects, [])
})

test('侧栏 soak（长）：单种子 3000 步混合操作，不变量全程成立、收尾无泄漏累积（固定存在）', () => {
  const b = bootStress()
  const defects = []
  b.ui.swap(); b.clock.frames(40)
  const roBase = b.host.resizeObservers.length
  const rnd = mulberry32(20261118)
  const pick = (a) => a[Math.floor(rnd() * a.length)]
  for (let i = 0; i < 3000; i += 1) {
    const op = Math.floor(rnd() * 9)
    if (op === 0) b.host.switchSession({ cardWidth: pick(CARD_WIDTHS), loading: rnd() < 0.3 })
    else if (op === 1) sidebarState.collapsed = !sidebarState.collapsed
    else if (op === 2) sidebarState.width = 240 + Math.floor(rnd() * 960)
    else if (op === 3) sidebarState.footH = pick([0, 40, 48, 64, 96])
    else if (op === 4) b.window.__setSize(320 + Math.floor(rnd() * 1200), 240 + Math.floor(rnd() * 700))
    else if (op === 5) { b.chat.close() }
    else if (op === 6) { b.chat.restore() }
    else if (op === 7) { b.host.setFocus(rnd() < 0.5 ? b.host.conv.card : null); b.host.fireDoc('focusin', { target: b.host.conv.card }) }
    else b.host.mutate()
    b.host.fireResize(); b.clock.frames(2)
    both(b, `soak-${i}`, defects)
    if (defects.length) break
  }
  /* 固定存在：close no-op，observer 常驻不累积；rAF/定时器落定归零。 */
  b.chat.close(); b.clock.advance(3500)
  assert.equal(b.internals.NATIVE.open, true, 'close no-op 窗仍开')
  assert.equal(b.host.resizeObservers.length, roBase, 'RO 不累积')
  assert.equal(b.clock.rafSize(), 0, 'rAF 归零')
  assert.equal(b.clock.timers.size, 0, '定时器归零')
  both(b, 'soak-final', defects)
  assert.deepEqual(defects, [])
})
