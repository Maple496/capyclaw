/**
 * `check:layers` 的契约测试：层定义、归层、依赖方向、L3 隔离、豁免格式与真实仓库结果。
 * 跑法：node --test scripts/checks/check-layers.test.mjs（已挂到 npm run test:layers 与 test:scripts）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  appKeyOfRelPath,
  ROOT,
  checkSuiteAdmission,
  classifyEdge,
  layerOfRelPath,
  loadManifest,
  main,
  packageNameOfSpecifier,
  parseSpecifiers,
} from './check-layers.mjs'

const manifest = loadManifest()
const layer = (id) => {
  const found = manifest.layers.find((entry) => entry.id === id)
  assert.ok(found, `缺少层 ${id}`)
  return found
}
const pkg = (name, layerId, rel) => ({ name, layer: layer(layerId), rel })

test('层定义覆盖五层 + 工具层，rank 唯一且有序', () => {
  assert.deepEqual(manifest.layers.map((entry) => entry.id), ['L0', 'L1', 'L2', 'L3', 'L4', 'T'])
  assert.deepEqual(manifest.layers.map((entry) => entry.rank), [0, 1, 2, 3, 4, 5])
  assert.ok(manifest.phase, '清单必须声明当前阶段')
})

test('路径归层：按目录前缀匹配，不误吞同前缀目录', () => {
  assert.equal(layerOfRelPath(manifest, 'layers/l0-foundation/capyclaw-foundation').id, 'L0')
  assert.equal(layerOfRelPath(manifest, 'layers/l1-drivers/capyclaw-tool-host').id, 'L1')
  assert.equal(layerOfRelPath(manifest, 'layers/l2-libraries/capyclaw-suite-kit').id, 'L2')
  assert.equal(layerOfRelPath(manifest, 'layers/l3-suites/ppt/workbench').id, 'L3')
  assert.equal(layerOfRelPath(manifest, 'layers/l4-shell/capyclaw-session-tabs').id, 'L4')
  assert.equal(layerOfRelPath(manifest, 'tooling/build').id, 'T')
  assert.equal(layerOfRelPath(manifest, 'meta/architecture.json'), null)
  assert.equal(layerOfRelPath(manifest, 'scripts/checks/check-layers.mjs'), null)
})

test('依赖方向：只允许 rank 大指向 rank 小', () => {
  assert.equal(
    classifyEdge(manifest, pkg('@t/l4', 'L4', 'layers/l4-shell/x'), pkg('@t/l0', 'L0', 'layers/l0-foundation/x')),
    null,
  )
  assert.match(
    classifyEdge(manifest, pkg('@t/l0', 'L0', 'layers/l0-foundation/x'), pkg('@t/l2', 'L2', 'layers/l2-libraries/y')),
    /逆向依赖/,
  )
  assert.match(
    classifyEdge(manifest, pkg('@t/l2', 'L2', 'layers/l2-libraries/y'), pkg('@t/l3', 'L3', 'layers/l3-suites/ppt')),
    /逆向依赖/,
  )
})

test('L3 同层隔离：跨 app 禁止，同一 app 内允许', () => {
  assert.match(
    classifyEdge(manifest, pkg('@t/ppt', 'L3', 'layers/l3-suites/ppt'), pkg('@t/canvas', 'L3', 'layers/l3-suites/canvas')),
    /跨 app 依赖/,
  )
  assert.equal(
    classifyEdge(manifest, pkg('@t/ppt-bridge', 'L3', 'layers/l3-suites/ppt'), pkg('@t/ppt-host', 'L3', 'layers/l3-suites/ppt/workbench')),
    null,
  )
})

test('同层默认允许（L0/L1/L2/L4）', () => {
  assert.equal(
    classifyEdge(manifest, pkg('@t/a', 'L4', 'layers/l4-shell/a'), pkg('@t/b', 'L4', 'layers/l4-shell/b')),
    null,
  )
  assert.equal(
    classifyEdge(manifest, pkg('@t/a', 'L2', 'layers/l2-libraries/a'), pkg('@t/b', 'L2', 'layers/l2-libraries/b')),
    null,
  )
})

test('运行期不得依赖工具层；工具层可以依赖运行期', () => {
  assert.match(
    classifyEdge(manifest, pkg('@t/app', 'L2', 'layers/l2-libraries/x'), pkg('@t/tool', 'T', 'tooling/tools/x')),
    /构建工具/,
  )
  assert.equal(
    classifyEdge(manifest, pkg('@t/tool', 'T', 'tooling/tools/x'), pkg('@t/app', 'L2', 'layers/l2-libraries/x')),
    null,
  )
})

test('说明符解析：静态/动态/require 都算，包名剥子路径', () => {
  const code = [
    "import a from './a.mjs'",
    "export { b } from '@capyclaw/x/lib/b.mjs'",
    "import('@scope/y/z')",
    "const c = require('plain-pkg/sub')",
  ].join('\n')
  assert.deepEqual(
    parseSpecifiers(code).sort(),
    ['./a.mjs', '@capyclaw/x/lib/b.mjs', '@scope/y/z', 'plain-pkg/sub'].sort(),
  )
  assert.equal(packageNameOfSpecifier('@capyclaw/x/lib/b.mjs'), '@capyclaw/x')
  assert.equal(packageNameOfSpecifier('plain-pkg/sub'), 'plain-pkg')
  assert.equal(packageNameOfSpecifier('@scope-only'), null)
  assert.equal(packageNameOfSpecifier(''), null)
})

test('app 归属只从 L3 路径取第一段', () => {
  assert.equal(appKeyOfRelPath('layers/l3-suites/ppt/workbench'), 'ppt')
  assert.equal(appKeyOfRelPath('layers/l3-suites/capyclaw/file-center'), 'capyclaw')
  assert.equal(appKeyOfRelPath('layers/l2-libraries/ppt'), null)
})

test('豁免表：阶段合法、理由非空、from/to 齐全', () => {
  const phases = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']
  for (const entry of manifest.exceptions) {
    assert.ok(phases.includes(entry.until), `until 不合法：${entry.until}`)
    assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length >= 10, '例外必须写清理由')
    assert.ok(entry.from && entry.to, '例外必须写 from/to')
  }
})

test('当前仓库通过层间依赖闸', () => {
  const result = main()
  assert.equal(result.ok, true, (result.errors || []).join('\n'))
  assert.ok(result.stats.packages > 0, '应至少扫描到一个包')
})

test('套件层准入：app / 占位 / 特殊成员三种形式放行，未登记目录变红', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-suite-admission-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (rel, files = {}) => {
    fs.mkdirSync(path.join(root, rel), { recursive: true })
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(root, rel, name), content)
  }
  write('layers/l3-suites/ok-app', { 'capyclaw.app.json': '{}' })
  write('layers/l3-suites/placeholder')
  write('layers/l3-suites/special-member', { 'package.json': '{}' })
  write('layers/l3-suites/rogue', { 'package.json': '{}' })
  const fixture = {
    ...manifest,
    ignoredPaths: [{ path: 'layers/l3-suites/placeholder', reason: 'fixture 占位' }],
    sidecars: [{ path: 'layers/l3-suites/special-member', role: 'target-agent', reason: 'fixture 特殊成员登记理由' }],
  }
  const { errors, stats } = checkSuiteAdmission(fixture, root)
  assert.equal(errors.length, 1, errors.join('\n'))
  assert.match(errors[0], /layers\/l3-suites\/rogue/)
  assert.equal(stats.apps, 1)
  assert.equal(stats.sidecars, 1)
  assert.equal(stats.ignored, 1)
})

test('特殊成员必须登记 role/reason，且不得与 app 重复', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-suite-sidecar-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'layers/l3-suites/a-app'), { recursive: true })
  fs.writeFileSync(path.join(root, 'layers/l3-suites/a-app', 'capyclaw.app.json'), '{}')
  const fixture = {
    ...manifest,
    ignoredPaths: [],
    sidecars: [
      { path: 'layers/l3-suites/a-app', role: 'target-agent', reason: '重复登记应被拒绝的理由' },
      { path: 'layers/l3-suites/missing', role: 'x', reason: '目录不存在的理由足够长' },
    ],
  }
  const { errors } = checkSuiteAdmission(fixture, root)
  assert.ok(errors.some((line) => /重复登记/.test(line)), errors.join('\n'))
  assert.ok(errors.some((line) => /不存在/.test(line)), errors.join('\n'))
})

test('真实清单：sidecars 条目齐全且当前仓库通过套件准入', () => {
  for (const entry of manifest.sidecars) {
    assert.ok(entry.path && entry.role, `特殊成员登记不完整：${JSON.stringify(entry)}`)
    assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length >= 10, `特殊成员必须写清 reason：${entry.path}`)
    assert.ok(!fs.existsSync(path.join(ROOT, entry.path, 'capyclaw.app.json')), `特殊成员不得同时是 app：${entry.path}`)
  }
  const { errors } = checkSuiteAdmission(manifest)
  assert.deepEqual(errors, [])
})