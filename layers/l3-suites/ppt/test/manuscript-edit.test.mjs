/**
 * 稿件层测试：块级寻址 + 编译上报。
 *
 * 这里守的是三条不肯让步的约束，不测 UI：
 *  1. 寻址用块 id，增删前后 id 不漂移；
 *  2. 容量/结构问题必须出现在 findings 里，且 error 会拦住写入；
 *  3. 块编辑失败要报出来，而不是悄悄留下半截稿。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { applyBlockOps, scanBlocks } from '../src/core/manuscript/edit.mjs'
import { compileManuscript } from '../src/core/manuscript/compile.mjs'

const SRC = `---
title: 测试稿
preset: clean
---

## 封面 {#p1 layout=cover}
kicker: 诊断

## 三个原因 {#p2 layout=bullets}
- 甲
- 乙

## 结束 {#p3 layout=end}
title: 结束
`

const kinds = (findings) => findings.map((f) => f.kind)
const levels = (findings) => findings.map((f) => f.level)

test('scanBlocks 按 ## 切块，id 取显式值，缺失时按位置派生', () => {
  const scan = scanBlocks(SRC)
  assert.deepEqual(scan.blocks.map((b) => b.id), ['p1', 'p2', 'p3'])
  assert.equal(scan.blocks[1].title, '三个原因')
  assert.equal(scan.blocks[1].attrs.layout, 'bullets')

  const loose = scanBlocks('## 甲\n- a\n\n## 乙\n- b\n')
  assert.deepEqual(loose.blocks.map((b) => b.id), ['p1', 'p2'])
})

test('replace 只改目标块，其他块的字节原样保留', () => {
  const before = scanBlocks(SRC)
  const r = applyBlockOps(SRC, [{ op: 'replace', id: 'p2', text: '- 甲\n- 乙\n- 丙' }])
  assert.equal(r.findings.length, 0)
  assert.equal(r.applied.length, 1)

  const after = scanBlocks(r.src)
  assert.equal(after.blocks.length, 3)
  assert.deepEqual(after.blocks.map((b) => b.id), ['p1', 'p2', 'p3'])
  assert.equal(after.blocks[0].body, before.blocks[0].body)
  assert.match(after.blocks[1].body, /丙/)
  assert.equal(after.blocks[2].body, before.blocks[2].body)
})

test('replace 可以换版式：改的是这一块的头，不是 deck 元素', () => {
  const r = applyBlockOps(SRC, [{
    op: 'replace',
    id: 'p2',
    layout: 'stat',
    text: '| 41% | 复购率 |\n| 33% | 新客复购 |',
  }])
  assert.equal(r.findings.length, 0)
  const b = scanBlocks(r.src).blocks[1]
  assert.equal(b.attrs.layout, 'stat')
  assert.equal(b.id, 'p2')
  const c = compileManuscript(r.src)
  assert.equal(c.ok, true)
  assert.equal(c.pages[1].layout, 'stat')
})

test('insert 用 after/before 定位，删除后 id 不漂移', () => {
  const ins = applyBlockOps(SRC, [
    { op: 'insert', id: 'p4', title: '风险', layout: 'bullets', after: 'p2', text: '- 一条风险' },
  ])
  assert.deepEqual(scanBlocks(ins.src).blocks.map((b) => b.id), ['p1', 'p2', 'p4', 'p3'])

  const del = applyBlockOps(ins.src, [{ op: 'remove', id: 'p2' }])
  assert.deepEqual(scanBlocks(del.src).blocks.map((b) => b.id), ['p1', 'p4', 'p3'])
})

test('move 重排，锚点不存在时不改变原文', () => {
  const moved = applyBlockOps(SRC, [{ op: 'move', id: 'p3', before: 'p1' }])
  assert.deepEqual(scanBlocks(moved.src).blocks.map((b) => b.id), ['p3', 'p1', 'p2'])

  const bad = applyBlockOps(SRC, [{ op: 'move', id: 'p3', before: 'nope' }])
  assert.equal(bad.src, SRC)
  assert.deepEqual(kinds(bad.findings), ['edit-block-not-found'])
})

test('块操作失败要报 error，且一个字都不写', () => {
  const r = applyBlockOps(SRC, [
    { op: 'replace', id: 'p2', text: '- 改好了' },
    { op: 'replace', id: 'nope', text: '- 改不到' },
  ])
  assert.equal(r.src, SRC)
  assert.equal(r.changed, false)
  assert.deepEqual(kinds(r.findings), ['edit-block-not-found'])
  assert.deepEqual(levels(r.findings), ['error'])
})

test('不认识的 op 与重复 id 都要报出来', () => {
  assert.deepEqual(kinds(applyBlockOps(SRC, [{ op: 'rename', id: 'p1' }]).findings), ['edit-unknown-op'])
  assert.deepEqual(
    kinds(applyBlockOps(SRC, [{ op: 'insert', id: 'p2', title: '撞车' }]).findings),
    ['edit-duplicate-id'],
  )
})

test('编译：7 个版式都能编译，且产物可被审计', () => {
  const src = `---
title: 全版式
preset: clean
---

## 封面 {#p1 layout=cover}
kicker: 说明

## 章节 {#p2 layout=section}
index: 1

## 要点 {#p3 layout=bullets}
- 一

## 两栏 {#p4 layout=two}
### 左
- a
### 右
- b

## 数字 {#p5 layout=stat}
| 70% | 复购 |
| 3.5x | 提速 |

## 引用 {#p6 layout=quote}
> 一句话

— 某人

## 结束 {#p7 layout=end}
`
  const c = compileManuscript(src)
  assert.equal(c.ok, true)
  assert.equal(c.deck.slides.length, 7)
  assert.deepEqual(c.blockIds, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'])
  assert.deepEqual(c.findings, [])
})

test('编译：结构不匹配是 error（会拦住写入）', () => {
  const c = compileManuscript('## 两栏没分栏 {#p1 layout=two}\n- 只有一条\n')
  assert.equal(c.ok, false)
  assert.deepEqual(kinds(c.findings), ['layout-needs-two-columns'])
  assert.deepEqual(levels(c.findings), ['error'])
})

test('编译：超容量是 warn + truncated，内容被截断但页面还在', () => {
  const long = '这'.repeat(60)
  const c = compileManuscript(`## 要点 {#p1 layout=bullets}\n- ${long}\n`)
  assert.equal(c.ok, true)
  assert.equal(c.deck.slides.length, 1)
  assert.deepEqual(kinds(c.findings), ['truncated'])
  assert.deepEqual(levels(c.findings), ['warn'])
  assert.match(c.findings[0].field, /^bullets\[0\]$/)
})

test('编译：省略 layout 时推断并上报，不静默', () => {
  const c = compileManuscript('## 没说版式 {#p1}\n- 一\n- 二\n')
  assert.equal(c.ok, true)
  assert.deepEqual(kinds(c.findings), ['layout-inferred'])
  assert.equal(c.stats.infos, 1)
})

test('编译是确定性的：同一份稿两次结果逐字节相同', () => {
  const strip = (c) => JSON.stringify({ deck: c.deck, findings: c.findings, blockIds: c.blockIds })
  assert.equal(strip(compileManuscript(SRC)), strip(compileManuscript(SRC)))
})

test('编译 30 页以上报 error 并丢弃多余页', () => {
  const pages = Array.from({ length: 32 }, (_, i) => `## 第 ${i + 1} 页 {#p${i + 1} layout=bullets}\n- 一\n`)
  const c = compileManuscript(pages.join('\n'))
  assert.equal(c.deck.slides.length, 30)
  assert.deepEqual(kinds(c.findings), ['too-many-slides'])
  assert.deepEqual(levels(c.findings), ['error'])
})

test('寻址可以省掉读块表：序号 2 等于 p2', () => {
  const r = applyBlockOps(SRC, [{ op: 'remove', id: '2' }])
  assert.deepEqual(r.findings, [])
  assert.deepEqual(scanBlocks(r.src).blocks.map((b) => b.id), ['p1', 'p3'])
})

test('寻址可以用标题，也可以用标题的唯一前缀', () => {
  const r = applyBlockOps(SRC, [
    { op: 'replace', id: '结束', text: '改了结束页' },
    { op: 'replace', id: '三个', text: 'title: 三个原因\n- 甲（改）\n- 乙' },
  ])
  assert.deepEqual(r.findings, [])
  assert.match(r.src, /改了结束页/)
  assert.match(r.src, /甲（改）/)
})

test('标题有歧义时拒绝并列出候选，不猜', () => {
  const src = '## 结论 A {#p1}\n\n## 结论 B {#p2}\n'
  const r = applyBlockOps(src, [{ op: 'remove', id: '结论' }])
  assert.equal(r.findings[0].kind, 'edit-ambiguous')
  assert.match(r.findings[0].message, /p1|p2/)
  assert.equal(r.src, src)
})

test('找不到块时把现有 id 列出来，省掉一次回读', () => {
  const r = applyBlockOps(SRC, [{ op: 'remove', id: 'p9' }])
  assert.equal(r.findings[0].kind, 'edit-block-not-found')
  assert.match(r.findings[0].message, /p1, p2, p3/)
})

/* 2026-11-27 实测（session-7fa2abbc）：稿子里 id 是零填充的 p01…p18，模型写「p1」
 * 被拒，白白多花一步，还把 18 个块 id 全回吐进上下文。差一个前导零不是猜意图。 */
test('近形 id：p1 ↔ p01 视为同一块（唯一命中才认）', () => {
  const padded = '## 封面 {#p01}\n\n## 三个原因 {#p02}\n- 甲\n\n## 结束 {#p03}\n'
  const r = applyBlockOps(padded, [{ op: 'replace', id: 'p1', text: 'kicker: 改封面' }])
  assert.deepEqual(r.findings, [], 'p1 应命中 p01')
  assert.match(r.src, /kicker: 改封面/)
  /* 原文里的 id 不变（归一化只作用在寻址，不重写稿件）。 */
  assert.match(r.src, /## 封面 \{#p01/)

  /* 重复数字的块（p1 与 p01 并存）→ 不猜，明确报歧义。 */
  const both = '## 甲 {#p1}\n\n## 乙 {#p01}\n'
  const amb = applyBlockOps(both, [{ op: 'remove', id: 'P1' }])
  assert.equal(amb.findings[0].kind, 'edit-ambiguous')
  assert.equal(amb.src, both)

  /* 前缀不同（q1 vs p01）不算近形。 */
  const miss = applyBlockOps(padded, [{ op: 'remove', id: 'q1' }])
  assert.equal(miss.findings[0].kind, 'edit-block-not-found')
})
