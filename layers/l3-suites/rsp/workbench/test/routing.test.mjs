/**
 * 能力路由卡契约（docs/能力路由规范.md）+ 2026-11-27 事故回归。
 *
 * 事故：session-633bdda9 用户说「帮我打开我的 bilibili」，模型把「打开」按本卡的
 * whenToUse（「打开某个程序」）判成桌面 GUI 动作，加载 remote-screen → rsp_status →
 * rsp_screen 去抓屏；用户手动中断，并澄清「自控是在进入 rsp 的时候默认连本机，
 * 不是默认进入 rsp」。
 *
 * 两处结构性缺口都在卡里补上，并由本测试钉死：
 *   ① 网站/网页/在线服务属于 browser 领域，不是桌面 GUI 动作；
 *   ② rsp_status 的 connected:true（常驻连接连上本机）不是「该进 RSP」的信号。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { ROUTING } from '../lib/tools.mjs'

test('rsp 路由卡：字段完整，能被 modeGate 采纳', () => {
  assert.ok(ROUTING, '必须导出 ROUTING')
  assert.ok(String(ROUTING.whenToUse || '').trim(), 'whenToUse 必填（空卡会被 modeGate 丢弃）')
  assert.ok(Array.isArray(ROUTING.entryTools) && ROUTING.entryTools.length > 0, 'entryTools 不能为空')
  assert.ok(ROUTING.entryTools.includes('rsp_status'), '入口第一步应是 rsp_status')
  assert.equal(ROUTING.skill, 'remote-screen')
  assert.equal(typeof ROUTING.order, 'number')
})

test('rsp 路由卡：把「打开网站/网页」明确排除给 browser 领域', () => {
  const notFor = (ROUTING.notFor || []).join('、')
  assert.match(notFor, /网站/, 'notFor 必须点名「打开网站/网页」不算 RSP 的活')
  assert.match(notFor, /browser/, 'notFor 必须把网站类任务指给 browser 领域')
  /* 反向守卫：不能把「打开某个程序」这类当桌面 GUI 说法的入口也删掉。 */
  const text = `${ROUTING.whenToUse} ${(ROUTING.triggers || []).join(' ')}`
  assert.match(text, /程序|窗口/, 'whenToUse/triggers 仍要写清桌面窗口类动作')
})

test('rsp 路由卡：澄清「已连接/默认自控」不是选 RSP 的理由', () => {
  const notFor = (ROUTING.notFor || []).join('、')
  assert.match(notFor, /自控|已连接/, '必须写明自控只是进入 RSP 后默认连本机，不是入口信号')
})