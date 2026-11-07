/**
 * scripts/lib/visibility.mjs 的测试。
 *
 * 这个工具存在的理由：扫描型闸（check:exports / check:foundation）直接遍历
 * 磁盘，于是本地磁盘上被 .gitignore 忽略、但未准入的目录会污染计数——
 * 本机曾显示 16 个插件，而干净检出只有 15，让人误判是否全绿。
 *
 * 判据是「git 是否跟踪」，不是「.gitignore 文本」：解除准入时只需删掉忽略行，
 * 跟踪语义不变。这里用真实仓的跟踪状态断言，并验证 enabled/退化路径。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { createVisibility } from '../lib/visibility.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..')

test('已跟踪的包可见，被忽略的未准入目录不可见', () => {
  const visibility = createVisibility(ROOT)
  assert.equal(visibility.enabled, true, '本仓在 git 工作树内，应启用可见性过滤')

  /* 正常入库的东西必须可见，否则闸会漏检 */
  assert.equal(visibility.isVisible(path.join(ROOT, 'packages', 'capyclaw-foundation')), true)
  assert.equal(visibility.isVisible(path.join(ROOT, 'projects', 'ppt', 'src', 'server')), true)
  assert.equal(visibility.isVisible(path.join(ROOT, 'extensions', 'official', 'capyclaw-publisher')), true)

  /* 未准入的 ink 项目被 .gitignore 忽略，磁盘上存在但不应参与闸 */
  assert.equal(visibility.isVisible(path.join(ROOT, 'projects', 'ink')), false,
    'projects/ink 未入库，不应参与闸统计')
})

test('仓库根恒可见（否则遍历入口会被自己挡掉）', () => {
  const visibility = createVisibility(ROOT)
  assert.equal(visibility.isVisible(ROOT), true)
})

test('仓外路径一律不可见', () => {
  const visibility = createVisibility(ROOT)
  assert.equal(visibility.isVisible(path.join(ROOT, '..', 'definitely-outside')), false)
  assert.equal(visibility.isVisible('C:\\Windows'), false)
})

test('git 不可用的工作目录退化为「全部可见」，不改变原有行为', () => {
  /* 用一个非 git 目录：临时目录通常不在工作树内 */
  const visibility = createVisibility(path.join(ROOT, 'node_modules'))
  assert.equal(visibility.enabled, false, 'git 不适用时应禁用过滤')
  assert.equal(visibility.isVisible(path.join(ROOT, 'node_modules', 'anything')), true,
    '退化时不得误挡任何路径，否则会把正常校验全部跳过')
})
