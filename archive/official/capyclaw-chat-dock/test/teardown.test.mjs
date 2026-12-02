/**
 * 卸载对称（页面改动契约）回归。
 *
 * 用户看到的差别（m00374）：「caption-map 取消插件立马生效，chat-dock 取消后界面纹丝不动、
 * 要重启」。宿主对两边都回 `application: "applied"`（live 摘 entry），差别只在插件有没有
 * 一条对称的拆卸 —— chat-dock 以前 apply 只挂不收：<style>、侧栏列 position、三个 window
 * 全局、舞台监听全留在页面上，所以只有刷新才复位。
 *
 * 现在 apply 走 window-kit 的页面账本（`WINDOW_KIT.effect`），本套盯死三件事：
 *   1. 装填后确实是内嵌态（面板在侧栏槽里、样式注入、全局名在、舞台监听在）；
 *   2. 跑掉 effect disposer 之后，页面逐项回到装填前（面板搬回原父、槽拆掉、列 position
 *      还原、样式摘掉、全局名删除、舞台监听摘掉、预留 padding 还原）；
 *   3. 幂等：再卸一次不抛错。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { bootStress, CHAT_WINDOW_ATTR, STYLE_ID } from './_host.mjs'

const SLOT_ATTR = 'data-capyclaw-dock-slot'

/* 装填到「已内嵌侧栏」的那一帧：boot → 舞台同步 → 追几帧几何。 */
function pinned() {
  const b = bootStress()
  b.ui.swap()
  b.clock.frames(6)
  return b
}

test('卸载对称：disposer 之后面板搬回原父、槽拆掉、列 position 还原', () => {
  const b = pinned()
  const N = b.internals.NATIVE
  const panel = b.host.conv.panel
  const home = b.host.conv.homeParent
  const col = b.host.sidebar.col
  assert.equal(N.open, true, '先钉上')
  assert.equal(panel.parentElement.attrs[SLOT_ATTR], '', '面板在侧栏槽里')
  assert.equal(col.written.position, 'relative', '列被补了 relative 当槽的定位父')

  b.dispose()

  assert.equal(N.open, false, '卸载后不再认为副窗开着')
  assert.equal(panel.parentElement, home, '面板搬回原父（React 单所有权）')
  assert.equal(panel.attrs[CHAT_WINDOW_ATTR], undefined, '摘掉会话面板标记')
  const slots = col.children.filter((n) => n.attrs[SLOT_ATTR] !== undefined)
  assert.deepEqual(slots, [], '自造的槽拆掉')
  assert.notEqual(col.written.position, 'relative', '列 position 还原')
  assert.deepEqual(b.host.errors, [])
})

test('卸载对称：注入的样式、window 全局名、舞台监听、侧栏预留一起撤', () => {
  const b = pinned()
  const scroller = b.host.sidebar.scroller
  assert.ok(b.headNodes.some((n) => n.id === STYLE_ID), '装填时注入了样式表')
  assert.equal(typeof b.window.__CAPYCLAW_NATIVE_CHAT__, 'object', '对外 API 全局名在')
  assert.ok((b.listeners['capyclaw:stage'] || []).length > 0, '装着舞台监听')
  assert.notEqual(scroller.written['padding-bottom'], undefined, '侧栏底部预留了空间')

  b.dispose()

  assert.equal(b.headNodes.some((n) => n.id === STYLE_ID), false, '<style> 摘掉：刷新后不留残影')
  assert.equal(b.window.__CAPYCLAW_NATIVE_CHAT__, undefined, 'API 全局名删除')
  assert.equal(b.window.__CAPYCLAW_WINDOW_FRAME__, undefined, 'WindowFrame 全局名删除')
  assert.equal(b.window.__CAPYCLAW_WINDOW_KIT__, undefined, 'window-kit 全局名删除')
  assert.deepEqual(b.listeners['capyclaw:stage'] || [], [], '舞台监听摘掉')
  assert.equal(scroller.written['padding-bottom'], undefined, '预留 padding 还原')
  assert.deepEqual(b.host.errors, [])
})

test('卸载幂等：重复跑 disposer 不抛错、不变形', () => {
  const b = pinned()
  b.dispose()
  assert.doesNotThrow(() => b.dispose())
  assert.equal(b.host.conv.panel.parentElement, b.host.conv.homeParent, '第二次卸载仍是原位')
  assert.deepEqual(b.host.errors, [])
})

/* 常驻态（PERMANENT=true）下 nativeClose 短路，观察器 / resize 监听唯一的活释放点
 * 是 unmountDock。以前这两样只写在 nativeClose 的死分支里 ⇒ 卸载后 MO 仍盯 document.body、
 * resize 监听仍在（热更旧闭包永驻）。这一组盯死释放与重建。 */
test('卸载对称：body 观察器与 resize 监听一起撤（常驻态唯一活释放点）', () => {
  const b = pinned()
  const N = b.internals.NATIVE
  assert.equal(N.open, true, '先钉上')
  assert.ok(N.observer, '钉住后建了 body 观察器')
  assert.equal(N.watching, true)
  assert.equal(N.watchingSize, true)
  assert.ok((b.listeners['resize'] || []).length > 0, '装着 resize 监听')
  assert.ok(b.host.observers.length > 0, 'MO 账本里有活的观察器')

  b.dispose()

  assert.equal(N.observer, null, '观察器引用清掉')
  assert.equal(N.watching, false, 'watching 复位：重挂载才重建，不沿用旧闭包')
  assert.equal(N.watchingSize, false, 'watchingSize 复位')
  assert.equal(N.onResize, null, 'resize 回调引用清掉')
  assert.deepEqual(b.listeners['resize'] || [], [], 'resize 监听摘掉')
  assert.deepEqual(b.host.observers, [], 'MO 账本清空：disconnect 真的断开了（含主题观察器）')
  assert.equal(N.prevPinEl, null, '换下者的旧节点引用不再攥着（内存滞留）')
  assert.equal(N.paintRect, null, '上一轮画过的矩形作废')
  /* 卸载后再敲 DOM / resize：没有回调白跑，也没有错误。 */
  assert.doesNotThrow(() => b.host.mutate())
  assert.doesNotThrow(() => b.window.__fire('resize'))
  assert.deepEqual(b.host.errors, [])
})

test('卸载后重挂载：观察器 / resize 重建，用的是新实例不是旧闭包', () => {
  const b = pinned()
  const N = b.internals.NATIVE
  const old = N.observer
  b.dispose()
  assert.equal(old.disconnected, true, '旧观察器确实断开')

  b.ui.swap()
  b.clock.frames(6)

  assert.equal(N.open, true, '卸载后仍能重新钉住')
  assert.ok(N.observer && N.observer !== old, '建的是新观察器（watching 已复位）')
  assert.equal(N.watching, true)
  assert.ok((b.listeners['resize'] || []).length > 0, 'resize 监听也重建')

  /* 重挂载走的是 applyStage（不重新登记 ctx.effect），第二次卸载直接调 unmountDock。 */
  b.internals.unmountDock()
  assert.deepEqual(b.host.observers, [], '再卸一次照样收干净')
  assert.deepEqual(b.listeners['resize'] || [], [])
  assert.deepEqual(b.host.errors, [])
})

test('常驻态 close() 是空操作：不关窗、不动观察器（死分支已删，语义不变）', () => {
  const b = pinned()
  const N = b.internals.NATIVE
  b.internals.nativeChat.close()
  assert.equal(N.open, true, 'close 不关常驻副窗')
  assert.ok(N.observer && !N.observer.disconnected, '观察器不受 close 影响')
  assert.equal(N.stowed, false, '不会被记成「用户主动收」')
  assert.deepEqual(b.host.errors, [])
  b.dispose()
  assert.deepEqual(b.host.observers, [], '释放仍归卸载路径')
})

test('缺底座不炸 boot：window-kit 没在模块图里时只告警 + 自己缺席', () => {
  const captured = []
  const fakeWindow = { __ModuleLoader__: { load(entry) { captured.push(entry) } } }
  const source = fs.readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  // eslint-disable-next-line no-new-func
  new Function('window', source)(fakeWindow)
  const entry = captured.find((one) => one.id === '@capyclaw/chat-dock')
  assert.ok(entry, 'chat-dock 应经 __ModuleLoader__.load 注册')

  const warnings = []
  const warn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    const mod = entry.factory((name) => {
      if (name === 'react') return { createElement: () => null }
      throw new Error(`未预期的依赖: ${name}`)
    })
    assert.doesNotThrow(() => assert.equal(mod.apply({ slots: {} }), null), 'apply 安静缺席，不炸 boot')
  } finally {
    console.warn = warn
  }
  assert.ok(warnings.some((line) => line.includes('@capyclaw/window-kit')), '告警点名缺的是哪个依赖')
})
