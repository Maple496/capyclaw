#!/usr/bin/env node
/**
 * 工作台一致性闸：把每个工作台的**真实插件入口**经 foundation 内核适配器挂进测试内核，按接入标准逐面自检。
 *
 * 为什么需要它（2026-12-08）：canvas/ppt 的 54 条能力描述符在运行中的宿主上被注册表整批拒收
 * （controlMode 词表不一致），但工具「注册成功」、单测全绿、准入闸没有 controlMode 检查——失败只
 * 体现在 `__host__` 与 warn 日志里。这里不依赖运行中的宿主，直接把入口挂进真实内核跑一遍。
 *
 * 查七面（与 scripts/test/workbench-conformance.test.mjs 共用同一个探针、同一份逐 app 期望）：
 *   routes 路由 / native 原生工具 / routing 路由卡 / http HTTP 面 / mcp MCP 面 / descriptors 描述符 / release 释放。
 * 任何一面不达标都让退出码为 1。新 app 接入零改动：有 workbench 表面就会被扫到。
 *
 * 用法：
 *   node tooling/build/check-workbench-conformance.mjs            # 全部 app（npm run check:conformance）
 *   node tooling/build/check-workbench-conformance.mjs ppt canvas  # 只跑指定 app id
 *
 * 桥型 app（browser/canvas/ppt/wall）测的是构建产物 `artifacts/plugin/<suite>/…/plugin.mjs`，
 * 产物缺失会提示先跑 `npm run build:<ns>`；没有 workbench( 入口的 app（capyclaw 底座 own-server）
 * 跳过并标注。内核起法与 scripts/test/app-scaffold.test.mjs 共用 lib/workbench-probe.mjs。
 */
import { APPS } from './apps.mjs'
import { FACE_NAMES, locateWorkbenchEntry, probeWorkbench } from './lib/workbench-probe.mjs'
import { WORKBENCH_EXPECTATIONS } from './lib/workbench-expectations.mjs'

const FACE_LABELS = {
  routes: '路由',
  native: '原生工具',
  routing: '路由卡',
  http: 'HTTP',
  mcp: 'MCP',
  descriptors: '描述符',
  release: '释放',
}

function cell(face) {
  if (!face) return 'FAIL'
  if (!face.applicable) return '不适用'
  return face.ok ? 'ok' : 'FAIL'
}

function faceProblems(probe) {
  const lines = []
  for (const name of FACE_NAMES) {
    const face = probe.faces?.[name]
    if (!face || !face.ok) {
      for (const problem of face?.problems?.length ? face.problems : [`${FACE_LABELS[name] || name}：未执行`]) {
        lines.push(`${problem}`)
      }
    }
  }
  return lines
}

function formatProbe(probe) {
  const tools = probe.tools?.registered?.length ?? 0
  /* 七面逐列出：少列一面（如 http / descriptors）时，那一面失败只能在下面的明细里看见。 */
  const cells = [
    probe.app.padEnd(8),
    String(tools).padStart(4),
    String(probe.descriptors?.registered ?? 0).padStart(5),
    FACE_NAMES.map((name) => cell(probe.faces?.[name]).padStart(5)).join('  '),
    probe.conformant ? 'ok' : 'FAIL',
  ]
  const lines = [`  ${cells.join('  ')}`]
  const detail = faceProblems(probe)
  if (probe.error) lines.push(`      错误：${probe.error}`)
  for (const message of detail.slice(0, 8)) lines.push(`      · ${String(message).split('\n')[0]}`)
  if (detail.length > 8) lines.push(`      · …另有 ${detail.length - 8} 条`)
  /* 失败的 app 附上它自己打的最后几行日志（成功的只留表，不刷屏）。 */
  if (!probe.conformant && probe.logs?.length) {
    for (const line of probe.logs.slice(-4)) lines.push(`      log ${line.split('\n')[0]}`)
  }
  return lines.join('\n')
}

const only = new Set(process.argv.slice(2))
const rows = []
const issues = []
const notes = []

for (const app of APPS) {
  if (only.size && !only.has(app.id)) continue
  const expected = WORKBENCH_EXPECTATIONS[app.id] || {}
  if (expected.skipReason) {
    notes.push(`${app.id}: skip——${expected.skipReason}`)
    continue
  }
  const located = locateWorkbenchEntry(app)
  if (located.issue) {
    issues.push(`${app.id}: ${located.issue}`)
    continue
  }
  if (located.skip) {
    notes.push(`${app.id}: ${located.skip}`)
    continue
  }
  const probe = await probeWorkbench(app, {
    entryUrl: located.entryUrl,
    mountPath: located.mountPath,
    domain: located.domain,
    suite: located.suite,
    services: expected.services || {},
  })
  rows.push(probe)
  if (!probe.conformant) {
    const failed = FACE_NAMES.filter((name) => !probe.faces?.[name]?.ok).map((name) => FACE_LABELS[name] || name)
    issues.push(`${app.id}: ${failed.join(' / ')} 不达标——${probe.error || faceProblems(probe).slice(0, 3).join('；') || '见上表'}`)
  }
}

console.log('工作台真实入口挂载探针（独立内核，不依赖运行中的宿主）')
console.log('  app       工具  描述符   路由  原生工具  路由卡   HTTP    MCP  描述符   释放  结果')
for (const probe of rows) console.log(formatProbe(probe))
if (!rows.length) console.log('  （没有可探的工作台）')
for (const note of notes) console.log(`· ${note}`)

if (issues.length) {
  console.error('✗ 工作台一致性不一致:\n- ' + issues.join('\n- '))
  process.exit(1)
}
console.log('✓ 全部工作台逐面自检通过')
