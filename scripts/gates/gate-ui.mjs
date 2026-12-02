/**
 * UI 线验收闸（gate:ui）——「一个共享内核 + 两条契约面」里的 UI 面。
 *
 * 断言的不变量（UI 产品可独立发版的充分条件）：
 *   1. 桥协议/模型一致：editor.bridge / doc.model 版本对账 + 适配器 conforms（check-bridge-conformance）；
 *   2. 并发同步安全：租约 / epoch / fencing / state 镜像 journal（共享 document-workbench 协议层，
 *      含 Canvas 46h 旧 owner 租约事故回归）；
 *   3. 渲染保真 / 编辑器离线快速失败：各 bridge 声明的 UI 回归测试。
 *
 * 与 gate:mcp 互不阻塞：UI 线不依赖 MCP 线验收，反之亦然。两条闸各自独立退出码。
 * UI 自我约束「纯投影」：人类输入与 agent 走同一 ops / journal（第三层已收编快捷栏到 /push）。
 *
 * 机制通用：遍历 BRIDGES；每个 bridge 的 UI 回归是声明式数据表（UI_TESTS），不为单一 bridge 单开接口。
 * 前置：产物已构建（check-bridge-conformance 读 suite 清单与适配器；canvas offline 回归起 relay）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { BRIDGES } from '../../tooling/build/bridges.mjs'
import { ROOT, Recorder, run } from '../e2e/harness.mjs'

/** 每个 bridge 的 UI 线回归测试（相对项目目录）。数据表，不是特例接口。 */
const UI_TESTS = {
  /* 渲染保真：离线渲染前把 /media/<sha> 读成 data URL（自带字节）。 */
  ppt: ['test/offline-render.test.mjs'],
  /* 编辑器离线必须立刻失败，不白等 12s（2026-11-07 旧 owner 租约事故回归）。 */
  canvas: ['test/offline.test.mjs'],
  /* browser 非文档桥（model:null）：UI 线 = 仪表盘壳保真 + 冷引擎诚实快速失败。 */
  browser: ['test/ui-offline.test.mjs'],
}

const tail = (r) => (r.stderr || r.stdout || '').split('\n').filter(Boolean).slice(-3).join(' ')

const rec = new Recorder('gate:ui')

rec.section('桥协议/模型一致性（check-bridge-conformance --offline）')
{
  const r = run('node', ['tooling/build/check-bridge-conformance.mjs', '--offline'], { capture: true })
  rec.check('check-bridge-conformance 通过', r.status === 0, tail(r))
}

rec.section('共享 UI 协议层：document-workbench（lease/epoch/session/state journal/写路径）')
{
  const r = run('npm', ['--prefix', 'layers/l2-libraries/capyclaw-document-workbench', 'test'], { capture: true })
  rec.check('document-workbench 单测通过', r.status === 0, tail(r))
}

rec.section('各 bridge UI 回归（渲染保真 / 编辑器离线快速失败）')
for (const bridge of BRIDGES) {
  const files = UI_TESTS[bridge.id] || []
  if (!files.length) { rec.skip(`${bridge.id} UI 回归`, '未声明 UI 回归测试'); continue }
  const projectDir = path.join(ROOT, 'layers/l3-suites', bridge.dir)
  const existing = files.filter((f) => fs.existsSync(path.join(projectDir, f)))
  if (!existing.length) { rec.skip(`${bridge.id} UI 回归`, '声明的测试文件不存在'); continue }
  const r = run('node', ['--test', ...existing], { cwd: projectDir, capture: true })
  rec.check(`${bridge.id} UI 回归通过（${existing.join(', ')}）`, r.status === 0, tail(r))
}

const summary = rec.summary()
process.exit(summary.fail ? 1 : 0)