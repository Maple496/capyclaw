/**
 * PPT 编辑器 main.js 静态守护回归（审计修复）。
 *
 * ppt main.js 顶层副作用多（document.documentElement/多模块 import），在 node 里
 * 功能 import 脆弱；照仓库 embedded-host-exec.test.mjs 的静态守护先例，对源码做
 * 确定性断言，守护三处修复不被回退：
 *   1. pagehide 加 event.persisted 判断（bfcache 冻结不释放租约）；
 *   2. 主题事件线幂等化：attachThemeListener 带 themeListenerAttached 闸，
 *      bootEditor 与 doSwitch（兜底 mount 路径）各调用一次——boot 失败后
 *      doSwitch 仍能补挂 uitheme-change 监听；
 *   3. __PPT_DEBUG 按审计结论保留（注释自称生产可保留、不暴露敏感信息）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = fs.readFileSync(path.join(HERE, '..', 'src', 'editor', 'main.js'), 'utf8')

test('pagehide：bfcache（event.persisted）不释放租约，真实卸载仍释放', () => {
  const m = SRC.match(/window\.addEventListener\('pagehide'[\s\S]*?\}\)/)
  assert.ok(m, '应能定位 pagehide 注册')
  assert.match(m[0], /if\s*\(event\s*&&\s*event\.persisted\)\s*return/, 'persisted=true 必须提前返回')
  assert.match(m[0], /session\.release\(\)/, '非 bfcache 路径仍释放租约')
})

test('attachThemeListener：幂等闸 + PptApp.on 可用性 guard', () => {
  assert.match(SRC, /let\s+themeListenerAttached\s*=\s*false/, '应有幂等旗标')
  const m = SRC.match(/function attachThemeListener\(\)\s*\{[\s\S]*?\n\}/)
  assert.ok(m, '应能定位 attachThemeListener 定义')
  assert.match(m[0], /if\s*\(themeListenerAttached\)\s*return/, '重复调用必须直接返回（防重复监听）')
  assert.match(m[0], /typeof\s+window\.PptApp\.on\s*!==\s*'function'/, '内核未就绪时不挂监听')
  assert.match(m[0], /window\.PptApp\.on\('uitheme-change'/, '挂的是 uitheme-change 事件')
  assert.match(m[0], /themeListenerAttached\s*=\s*true/, '成功后置位旗标')
})

test('attachThemeListener 在 bootEditor 与 doSwitch 兜底路径各注册一次', () => {
  const calls = SRC.match(/attachThemeListener\(\)/g) || []
  assert.ok(calls.length >= 2, `至少两个调用点（boot + doSwitch），实际 ${calls.length}`)
  const idxDoSwitch = SRC.indexOf('async function doSwitch(')
  assert.ok(idxDoSwitch > 0, '应能定位 doSwitch')
  /* boot 调用在 doSwitch 定义之前（bootEditor 内）；doSwitch 调用在其定义之后。 */
  const bootCall = SRC.indexOf('attachThemeListener()')
  assert.ok(bootCall > 0 && bootCall < idxDoSwitch, 'bootEditor 内应有调用')
  const switchCall = SRC.indexOf('attachThemeListener()', idxDoSwitch)
  assert.ok(switchCall > idxDoSwitch, 'doSwitch（兜底 mount 路径）内应有调用')
  /* doSwitch 的调用必须在 ensureRuntime 之后、mount 之前后紧邻的兜底段里：
     至少确认它出现在 isMounted 检查之前（保证兜底 mount 也带上监听）。 */
  const idxMounted = SRC.indexOf('isMounted()', idxDoSwitch)
  assert.ok(switchCall < idxMounted, 'doSwitch 应在兜底 mount 检查前补挂监听')
})

test('__PPT_DEBUG 按审计结论保留（生产可保留、不暴露敏感信息）', () => {
  assert.match(SRC, /window\.__PPT_DEBUG\s*=/, '__PPT_DEBUG 应保留')
})