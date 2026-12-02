/**
 * 切会话重钉回归（用户报的「点其他会话卡死」）：旧面板被 React 卸载时，原父的容错补丁
 * 吞掉 removeChild 并打 __capyclawSwallowed —— 它是僵尸，**只摘不复活**（detachFromSidebar）。
 * 搬回原父会让它复活在主区、比槽里的新节点大，largestVisible 下一拍又选它 → 新旧轮流重钉死循环。
 *
 * 四组断言：
 *  1. 切会话：僵尸不复活、新面板进槽、原父补丁保留（React 后续清理不抛错）；
 *  2. 多拍不来回：过渡态僵尸抢 largestVisible 被 prevPinEl 挡下，重钉计数 == 1；
 *  3. 合法切回：同节点一整拍清掉断环记忆后，切回上一会话正常重钉（不误挡）；
 *  4. detachFromSidebar / healStalePin 单测：槽摘、空槽拆、列 position 还原、home/swallowed 清、
 *     原父补丁保留；heal 见 swallowed 只摘不复活、活节点才搬回原父。
 *  5. 折叠期切会话→展开自动进槽（re-adopt 缺口回归：applyComposerGeometry 补采纳）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { bootStress, invariants, makeNode, sidebarState, CHAT_WINDOW_ATTR } from './_host.mjs'

const SLOT = 'data-capyclaw-dock-slot'
const inSlot = (n) => !!n && !!n.parentElement && n.parentElement.attrs[SLOT] !== undefined
const fullBox = { left: 0, top: 0, width: 900, height: 600 }
const zeroBox = { left: 0, top: 0, width: 0, height: 0 }

test('切会话：被 React 卸载的旧面板是僵尸——只摘不复活，新面板进槽，原父补丁保留', () => {
  const b = bootStress()
  const I = b.internals
  const defects = []
  const convA = b.host.conv
  const A = convA.panel
  const homeA = convA.homeParent
  assert.equal(I.NATIVE.el, A, 'boot 即钉住当前会话')
  assert.ok(inSlot(A), 'boot 后面板在侧栏槽里')
  assert.ok(homeA.__capyclawPatched, '原父带着容错补丁')

  /* React 卸载 A：原父已不含 A（被搬进槽）→ 补丁吞掉 removeChild 并打僵尸标记。 */
  homeA.removeChild(A)
  assert.equal(A.__capyclawSwallowed, true, '吞掉的 removeChild 打僵尸标记')
  assert.ok(inSlot(A), '吞掉不等于搬走：A 此刻还在槽里')

  /* 切到 B：MO 重钉分支见 swallowed → detach（只摘不复活），再 adopt B。 */
  const convB = b.host.switchSession()
  const B = convB.panel
  assert.equal(I.NATIVE.el, B, '重钉到新会话面板')
  assert.ok(inSlot(B), 'B 进槽')
  assert.equal(globalThis.document.contains(A), false, '僵尸脱离文档，不复活在主区')
  assert.equal(A.__capyclawDockHome, null, 'home 清掉')
  assert.equal(A.__capyclawSwallowed, false, '僵尸标记清掉')
  assert.equal(homeA.children.length, 0, '原父里没有复活的 A')
  assert.ok(homeA.__capyclawPatched, '原父补丁保留：React 后续清理不抛错')
  assert.equal(I.NATIVE.prevPinEl, A, '断环记忆记下换下者')
  /* 槽唯一：列里只有一个槽，且装着 B。 */
  assert.equal(b.host.sidebar.col.querySelectorAll(`[${SLOT}]`).length, 1, '槽唯一')
  invariants(b, 'repin-zombie', defects)
  assert.deepEqual(defects, [])
  assert.deepEqual(b.host.errors, [])
})

test('多拍不来回：过渡态僵尸抢 largestVisible 被 prevPinEl 挡下（重钉计数 == 1）', () => {
  const b = bootStress()
  const I = b.internals
  const convA = b.host.conv
  const A = convA.panel
  const homeA = convA.homeParent
  homeA.removeChild(A) // React 卸载 → 僵尸标记
  const convB = b.host.switchSession()
  const B = convB.panel
  let repins = 1 // A → B 这一次
  const slotB = B.parentElement
  const countRepin = (before) => { if (I.NATIVE.el !== before) repins += 1 }

  /* 过渡态：React 把僵尸短暂挂回且比 B 大 —— largestVisible 会选 A。
   * prevPinEl === A ⇒ 这一拍不重钉回去（否则新旧轮流钉 = 用户看到的卡死）。 */
  homeA.appendChild(A)
  convA.panelBox = fullBox
  convB.panelBox = { left: 0, top: 0, width: 800, height: 600 }
  const beforeThreat = I.NATIVE.el
  b.host.mutate()
  countRepin(beforeThreat)
  assert.equal(I.NATIVE.el, B, '抢选被断环记忆挡下：不钉回僵尸')
  assert.equal(B.parentElement, slotB, 'B 还在原来那个槽里')
  /* React 完成卸载：僵尸再次脱离、尺寸归 0。 */
  homeA.removeChild(A)
  convA.panelBox = zeroBox
  convB.panelBox = fullBox

  /* 之后许多拍都停在 B：不来回、槽不换、observer 不叠。 */
  const roBase = b.host.resizeObservers.length
  const moBase = b.host.observers.length
  for (let i = 0; i < 12; i += 1) {
    const before = I.NATIVE.el
    b.host.mutate()
    b.clock.frames(3)
    b.host.fireResize()
    countRepin(before)
    assert.equal(I.NATIVE.el, B, `第 ${i} 拍仍钉 B`)
    assert.equal(B.parentElement, slotB, `第 ${i} 拍槽不换`)
  }
  assert.equal(repins, 1, '整个振荡窗口只重钉了一次')
  assert.equal(b.host.resizeObservers.length, roBase, 'RO 不累积')
  assert.equal(b.host.observers.length, moBase, 'MO 不累积')
  assert.equal(b.host.sidebar.col.querySelectorAll(`[${SLOT}]`).length, 1, '槽唯一')
  assert.deepEqual(b.host.errors, [])
})

test('合法切回：同节点一整拍清断环记忆后，切回上一会话正常重钉（不误挡）', () => {
  const b = bootStress()
  const I = b.internals
  const defects = []
  const convA = b.host.conv
  const A = convA.panel
  const homeA = convA.homeParent
  homeA.removeChild(A)
  const convB = b.host.switchSession()
  const B = convB.panel
  const homeB = convB.homeParent
  assert.equal(I.NATIVE.prevPinEl, A)

  /* 停在 B 一整拍（root === NATIVE.el）⇒ 断环记忆清掉。 */
  b.host.mutate()
  assert.equal(I.NATIVE.prevPinEl, null, '同节点一整拍清记忆')

  /* 用户合法切回 A：A 重新可见、B 隐藏。prevPinEl 已清 ⇒ 不被误挡，正常重钉。 */
  homeA.appendChild(A)
  convA.panelBox = fullBox
  convB.panelBox = zeroBox
  b.host.conv = convA
  b.host.mutate()
  assert.equal(I.NATIVE.el, A, '合法切回重钉到 A')
  assert.ok(inSlot(A), 'A 进槽')
  assert.equal(B.parentElement, homeB, 'B 不是僵尸：搬回原父，不复活在主区浮着')
  assert.equal(homeB.__capyclawPatched, false, 'B 的原父补丁还原')
  assert.equal(I.NATIVE.prevPinEl, B, '断环记忆换成 B')
  invariants(b, 'repin-switch-back', defects)
  assert.deepEqual(defects, [])
  assert.deepEqual(b.host.errors, [])
})

test('detachFromSidebar 单测：槽摘 / 空槽拆 / 列 position 还原 / home 与 swallowed 清 / 原父补丁保留', () => {
  const b = bootStress()
  const I = b.internals
  const el = I.NATIVE.el
  const home = el.__capyclawDockHome.parent
  const col = b.host.sidebar.col
  assert.ok(inSlot(el))
  assert.equal(col.style.position, 'relative', '列补了 relative 作槽包含块')

  el.__capyclawSwallowed = true // 模拟已被 React 卸载
  I.detachFromSidebar(el)
  assert.equal(el.parentNode, null, '从槽里摘掉')
  assert.equal(col.querySelector(`[${SLOT}]`), null, '空槽拆掉')
  assert.equal(col.style.position, '', '列 position 还原（原值空 → 删键）')
  assert.equal(col.__capyclawColPos, null, '原值记账清掉')
  assert.equal(el.__capyclawDockHome, null)
  assert.equal(el.__capyclawSwallowed, false)
  assert.ok(home.__capyclawPatched, '原父补丁保留：React 后续清理不抛错')
  assert.equal(home.children.length, 0, '不复活')
  /* 原父再卸载一次（React 清理）也不抛错、不再打标记到别处。 */
  home.removeChild(el)
  assert.deepEqual(b.host.errors, [])
})

test('healStalePin：swallowed 僵尸只摘不复活；活节点才搬回原父', () => {
  const stale = []
  const b = bootStress({ stale })
  const I = b.internals
  const slot = I.NATIVE.el.parentElement
  /* 僵尸旧钉：带着标记 + swallowed，挂在槽里（上一版没放开就退场）。 */
  const homeZ = makeNode()
  const z = makeNode()
  z.setAttribute(CHAT_WINDOW_ATTR, '')
  z.__capyclawDockHome = { parent: homeZ, next: null }
  z.__capyclawSwallowed = true
  slot.appendChild(z)
  /* 活旧钉：没被卸载（热更后仍被 React 持有）。 */
  const homeL = makeNode()
  const live = makeNode()
  live.setAttribute(CHAT_WINDOW_ATTR, '')
  live.__capyclawDockHome = { parent: homeL, next: null }
  slot.appendChild(live)
  stale.push(z, live)

  I.healStalePin()
  assert.equal(z.parentNode, null, '僵尸只摘')
  assert.equal(homeZ.children.length, 0, '僵尸不复活在原父')
  assert.equal(z.__capyclawDockHome, null)
  assert.equal(live.parentElement, homeL, '活节点搬回原父')
  assert.ok(!homeL.__capyclawPatched, '活节点原父无补丁残留（从未补丁/已还原）')
  assert.equal(I.NATIVE.el.parentElement, slot, '当前钉不受影响')
  assert.deepEqual(b.host.errors, [])
})

test('重钉不泄漏：连切 20 会话，observer / 槽 / 僵尸相对基线不累积', () => {
  const b = bootStress()
  const I = b.internals
  const defects = []
  const roBase = b.host.resizeObservers.length
  const moBase = b.host.observers.length
  const zombies = []
  for (let i = 0; i < 20; i += 1) {
    const old = b.host.conv
    old.homeParent.removeChild(old.panel) // React 卸载 → 僵尸
    zombies.push(old.panel)
    b.host.switchSession()
    b.clock.frames(4)
    assert.ok(inSlot(I.NATIVE.el), `第 ${i} 切后面板在槽里`)
    assert.equal(b.host.sidebar.col.querySelectorAll(`[${SLOT}]`).length, 1, `第 ${i} 切后槽唯一`)
  }
  for (const z of zombies) {
    assert.equal(globalThis.document.contains(z), false, '僵尸全部脱离文档')
    assert.equal(z.__capyclawDockHome, null)
  }
  assert.equal(b.host.resizeObservers.length, roBase, 'RO 相对基线不累积')
  assert.equal(b.host.observers.length, moBase, 'MO 相对基线不累积')
  invariants(b, 'repin-20', defects)
  assert.deepEqual(defects, [])
  assert.deepEqual(b.host.errors, [])
})

test('折叠期切会话→展开自动进槽：re-adopt 缺口回归（applyComposerGeometry 补采纳）', () => {
  const b = bootStress()
  const I = b.internals
  const defects = []
  const LOST = 'data-capyclaw-sidebar-lost'
  assert.ok(inSlot(I.NATIVE.el), 'boot 后面板在槽里')

  /* 1. 折叠：sidebarPanel 判 null ⇒ lost，面板/座位一起藏（唯一隐藏档）。 */
  sidebarState.collapsed = true
  b.host.fireResize()
  b.host.mutate()
  assert.equal(I.NATIVE.open, true, '固定存在：折叠也不关')
  assert.notEqual(I.NATIVE.el.attrs[LOST], undefined, 'lost 标记挂上')
  assert.equal(I.NATIVE.el.written.visibility, 'hidden', '唯一隐藏档=lost')

  /* 2. 折叠期切会话：dockSlot()=null，重钉的 adopt 失败 ⇒ 新面板留主区原父、无采纳账。
   *    旧面板先被 React 卸载（僵尸）：detach 只摘不复活，空槽拆掉。 */
  const homeOld = b.host.conv.homeParent
  homeOld.removeChild(b.host.conv.panel)
  const convB = b.host.switchSession()
  const B = convB.panel
  const homeB = convB.homeParent
  assert.equal(I.NATIVE.el, B, '重钉到新会话')
  assert.equal(B.parentElement, homeB, 'adopt 失败：新面板留在主区原父（缺口场景）')
  assert.ok(!B.__capyclawDockHome, '没有采纳账')
  assert.equal(b.host.sidebar.col.querySelector(`[${SLOT}]`), null, '折叠期空槽已拆')
  assert.notEqual(B.attrs[LOST], undefined, 'lost 标记带到新面板')

  /* 3. 展开：applyComposerGeometry 里 setSidebarLost(false) 之后补一次 adoptIntoSidebar。 */
  sidebarState.collapsed = false
  b.host.fireResize()
  b.host.mutate()
  b.clock.frames(6)

  /* 4. 自动进槽 + 自愈：不用等下次切会话。 */
  assert.ok(inSlot(B), '展开后面板自动进槽')
  assert.ok(B.__capyclawDockHome, '采纳账补上')
  assert.equal(B.__capyclawDockHome.parent, homeB, '账指向原父')
  assert.ok(homeB.__capyclawPatched, '原父容错补丁在（React 清理不抛错）')
  assert.equal(B.attrs[LOST], undefined, 'lost 标记摘除')
  assert.notEqual(B.written.visibility, 'hidden', '面板可见')
  assert.equal(b.host.sidebar.col.querySelectorAll(`[${SLOT}]`).length, 1, '槽唯一')
  assert.equal(b.host.sidebar.col.style.position, 'relative', '列补 relative 作槽包含块')

  /* 5. 采纳态一致性不变量：有 home ⇒ 必须在槽，此场景不再走容忍分支。 */
  invariants(b, 'repin-readopt', defects)
  assert.deepEqual(defects, [])
  assert.deepEqual(b.host.errors, [])
})
