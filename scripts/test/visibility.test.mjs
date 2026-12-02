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
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createVisibility } from '../lib/visibility.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..')

/** 从 git 索引取样本：布局会变，索引不会撒谎。 */
function gitLsFiles(root) {
  const result = spawnSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 })
  if (result.status !== 0) return []
  return String(result.stdout).split('\0').filter(Boolean).map((p) => p.split('\\').join('/'))
}

test('已跟踪的包可见，被忽略的未准入目录不可见', () => {
  const visibility = createVisibility(ROOT)

  /* 索引与磁盘布局脱节（目录整体搬迁未提交）时，可见性过滤会主动降级成
   * "按磁盘扫描"，此时不做"未入库 ⇒ 不可见"的判断；这是 2026-11-09 修掉的
   * 假红：拿不可信的索引当过滤依据会让每个扫描闸看到 0 个包。 */
  if (visibility.stale) {
    assert.equal(visibility.enabled, false, '索引脱节时应停用过滤而不是假装看不见一切')
    assert.equal(visibility.isVisible(ROOT), true)
    assert.equal(visibility.isVisible(path.join(ROOT, 'A')), true, '降级时仓内路径必须可见')
    return
  }

  assert.equal(visibility.enabled, true, '本仓在 git 工作树内，应启用可见性过滤')

  /* 正常入库的东西必须可见，否则闸会漏检。
   * 样本从 git 索引里现取：仓的目录布局在重构中会变（A/B/C），把具体路径写死
   * 会让测试因"布局变了"而红，而不是因"可见性坏了"而红。 */
  const tracked = gitLsFiles(ROOT)
  assert.ok(tracked.length > 0, '仓必须有被跟踪的文件')
  const sampleDir = tracked.find((file) => file.includes('/'))
  assert.ok(sampleDir, '样本必须来自子目录')
  const topDir = sampleDir.split('/')[0]
  assert.equal(visibility.isVisible(path.join(ROOT, topDir)), true, `已跟踪目录 ${topDir} 必须可见`)
  assert.equal(visibility.isVisible(path.join(ROOT, sampleDir)), true, `已跟踪路径 ${sampleDir} 必须可见`)

  /* 未准入的 ink 项目被 .gitignore 忽略，磁盘上存在但不应参与闸 */
  if (fs.existsSync(path.join(ROOT, 'layers/l3-suites/ink'))) {
    assert.equal(visibility.isVisible(path.join(ROOT, 'layers/l3-suites/ink')), false,
      'projects/ink 未入库，不应参与闸统计')
  }
})

test('仓库根恒可见（否则遍历入口会被自己挡掉）', () => {
  const visibility = createVisibility(ROOT)
  assert.equal(visibility.isVisible(ROOT), true)
})

test('仓外路径一律不可见', () => {
  const visibility = createVisibility(ROOT)
  /* 降级（索引脱节）只放宽"是否入库"，仓外 containment 依然成立——否则扫描器
   * 会顺着 `..` 走出仓库，把别的项目当成自家包统计。 */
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
