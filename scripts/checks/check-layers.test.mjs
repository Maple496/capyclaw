/**
 * `check:layers` 的契约测试：框架层定义、归层、依赖方向、豁免格式与真实仓库结果。
 * 跑法：node --test scripts/checks/check-layers.test.mjs（已挂到 npm run test:layers 与 test:scripts）。
 *
 * 框架仓只有 L0/L1/L2/L4 + 工具层；本闸只约束框架自己的包，不包含任何套件准入逻辑。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ROOT,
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

test('层定义覆盖框架四层 + 工具层，rank 唯一且有序', () => {
  assert.deepEqual(manifest.layers.map((entry) => entry.id), ['L0', 'L1', 'L2', 'L4', 'T'])
  assert.deepEqual(manifest.layers.map((entry) => entry.rank), [0, 1, 2, 4, 5])
  assert.ok(manifest.phase, '清单必须声明当前阶段')
})

test('路径归层：按目录前缀匹配，不误吞同前缀目录', () => {
  assert.equal(layerOfRelPath(manifest, 'layers/l0-foundation/capyclaw-foundation').id, 'L0')
  assert.equal(layerOfRelPath(manifest, 'layers/l1-drivers/capyclaw-tool-host').id, 'L1')
  assert.equal(layerOfRelPath(manifest, 'layers/l2-libraries/capyclaw-suite-kit').id, 'L2')
  assert.equal(layerOfRelPath(manifest, 'layers/l4-shell/capyclaw-session-tabs').id, 'L4')
  assert.equal(layerOfRelPath(manifest, 'tooling/build').id, 'T')
  assert.equal(layerOfRelPath(manifest, 'layers/l3-suites/ppt/workbench'), null)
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
    classifyEdge(manifest, pkg('@t/l2', 'L2', 'layers/l2-libraries/y'), pkg('@t/l4', 'L4', 'layers/l4-shell/x')),
    /逆向依赖/,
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

test('框架清单不含套件层与套件准入字段（只描述框架四层 + 工具层）', () => {
  assert.ok(!manifest.layers.some((entry) => entry.id === 'L3'), '框架仓不得再声明 L3 套件层')
  assert.equal('sidecars' in manifest, false, '框架清单不得保留套件特殊成员字段')
  assert.equal('ignoredPaths' in manifest, false, '框架清单不得保留套件占位目录字段')
  assert.equal(manifest.rules?.externalApps, undefined, '框架清单不得保留套件层准入开关')
  assert.ok(!ROOT.endsWith('l3-suites'))
})
