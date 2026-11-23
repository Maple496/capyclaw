/**
 * 文档模型层测试：稳定 ID / 清单投影 / 定位器 / 编辑计划 / 校验。
 *
 * 用两份真实形态的 fixture：
 *   - deck：PPT 的 slides/elements（role 化 ID，如 lt_stat_value_0_1）
 *   - doc：Canvas 的元素流（多数元素没有 ID，需要按路径寻址）
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  applyPlan, buildManifest, describeIssues, ensureIds, locate, locateAll, LocatorError,
  nodePath, planEdit, plainText, slotId, validateManifest,
} from '../src/model/index.mjs'

/* ---------------- fixtures ---------------- */

const deckSchema = {
  pages: (doc) => doc.slides,
  pageId: (page, i) => page.id || `slide-${i}`,
  nodes: (page) => page.elements,
  nodeId: (el) => el.id,
  nodeType: (el) => el.type,
  role: (el) => (el.id && el.id.includes('title') ? 'title'
    : el.id && el.id.includes('val') ? 'value'
      : el.id && el.id.includes('lab') ? 'label'
        : null),
  box: (el) => ({ x: el.left, y: el.top, w: el.width, h: el.height }),
  text: (el) => el.content ?? el.text ?? '',
  pageSize: () => ({ w: 1000, h: 562.5 }),
}

const deck = {
  slides: [
    {
      id: 'slide-0',
      elements: [
        { id: 'lt_cover_title_0', type: 'text', left: 60, top: 160, width: 880, height: 120, content: '<p>AI 工作流助手</p>' },
        { id: 'lt_cover_sub_0', type: 'text', left: 60, top: 300, width: 880, height: 70, content: '<p>把重复流程交给 AI</p>' },
      ],
    },
    {
      id: 'slide-1',
      elements: [
        { id: 'lt_stat_title_2', type: 'text', left: 60, top: 40, width: 880, height: 60, content: '<p>上线 8 周，效率变化</p>' },
        { id: 'lt_stat_val_0_0', type: 'text', left: 60, top: 170, width: 277, height: 140, content: '<p>70%</p>' },
        { id: 'lt_stat_val_0_1', type: 'text', left: 361, top: 170, width: 277, height: 140, content: '<p>3.5x</p>' },
        { id: 'lt_stat_lab_0_1', type: 'text', left: 361, top: 326, width: 250, height: 72, content: '<p>流程平均交付速度</p>' },
      ],
    },
  ],
}

const canvasSchema = {
  pages: (doc) => [doc[1]],
  nodes: (page) => page,
  pageId: () => 'doc',
  nodeType: (el) => el.type || 'text',
}

/* Canvas 是「三区元素流」：这里取 main 区作为一页。 */
const canvasDoc = ['main', [
  { value: '标题', type: 'text' },
  { value: '正文第一段', type: 'text' },
  { type: 'table', trList: [] },
]]

/* ---------------- ids ---------------- */

test('slotId 生成确定性 ID，非法字符被压平', () => {
  assert.equal(slotId('cover', 'title', 0), 'cover_title_0')
  assert.equal(slotId('stat value', '0/1'), 'stat-value_0-1')
  assert.equal(slotId('', null, undefined), 'item')
})

test('nodePath：页/节点/子节点', () => {
  assert.equal(nodePath(2, 3), 'p2/n3')
  assert.equal(nodePath(2, 3, 1), 'p2/n3/c1')
})

test('ensureIds 只给缺失 ID 的节点补 ID，且可重复执行', () => {
  const input = [{ id: 'keep' }, {}, {}]
  const once = ensureIds(input, { pageIndex: 1, slot: 'n' })
  const twice = ensureIds(once, { pageIndex: 1, slot: 'n' })
  assert.equal(once[0].id, 'keep')
  assert.equal(once[1].id, 'n_1_1')
  assert.deepEqual(twice.map((n) => n.id), once.map((n) => n.id))
})

/* ---------------- manifest ---------------- */

test('清单投影：ID/路径/角色/几何/文本一次拿到', () => {
  const m = buildManifest(deck, deckSchema)
  assert.equal(m.pages.length, 2)
  assert.equal(m.nodes.length, 6)
  const card = m.byId.get('lt_stat_val_0_1')
  assert.equal(card.page, 1)
  assert.equal(card.path, 'p1/n2')
  assert.equal(card.role, 'value')
  assert.deepEqual(card.box, { x: 361, y: 170, w: 277, h: 140 })
  assert.equal(card.text, '3.5x', 'HTML 片段被压成纯文本')
  assert.equal(m.byPath.get('p1/n2').id, 'lt_stat_val_0_1')
})

test('清单投影兼容无 ID 的元素流（Canvas 形态）', () => {
  const m = buildManifest(canvasDoc, canvasSchema)
  assert.deepEqual(m.nodes.map((n) => n.id), ['doc_n0', 'doc_n1', 'doc_n2'])
  assert.equal(m.nodes[1].text, '正文第一段')
  assert.equal(m.nodes[2].type, 'table')
})

test('plainText 剥离标签与实体', () => {
  assert.equal(plainText('<p>a<br>b</p><strong>c</strong>'), 'a\nb\nc')
  assert.equal(plainText('&lt;tag&gt; &amp; co'), '<tag> & co')
})

/* ---------------- locate ---------------- */

test('按 ID / 路径 / 角色 / 文本 / 类型 定位', () => {
  const m = buildManifest(deck, deckSchema)
  assert.equal(locate(m, 'lt_stat_val_0_1').text, '3.5x')
  assert.equal(locate(m, { id: 'lt_cover_title_0' }).page, 0)
  assert.equal(locate(m, { path: 'p1/n1' }).id, 'lt_stat_val_0_0')
  assert.equal(locate(m, { page: 1, role: 'title' }).id, 'lt_stat_title_2')
  assert.equal(locate(m, { text: ['3.5x'] }).id, 'lt_stat_val_0_1')
  assert.equal(locate(m, { page: 1, type: 'text', index: 1 }).id, 'lt_stat_val_0_0')
})

test('文本定位多个片段取交集（AND）', () => {
  const m = buildManifest(deck, deckSchema)
  assert.equal(locate(m, { text: ['流程', '交付'] }).id, 'lt_stat_lab_0_1')
  assert.throws(() => locate(m, { text: ['流程', '不存在的词'] }), (error) => error.code === 'LOCATOR_NOT_FOUND')
})

test('定位不唯一时给出候选，而不是瞎猜', () => {
  const m = buildManifest(deck, deckSchema)
  let err = null
  try { locate(m, { role: 'value' }) } catch (caught) { err = caught }
  assert.ok(err instanceof LocatorError)
  assert.equal(err.code, 'LOCATOR_AMBIGUOUS')
  assert.equal(err.candidates.length, 2)
  assert.match(err.message, /补充条件/)
})

test('locateAll 稳定排序，locate 只在唯一时返回', () => {
  const m = buildManifest(deck, deckSchema)
  const hits = locateAll(m, { role: 'value' })
  assert.deepEqual(hits.map((n) => n.id), ['lt_stat_val_0_0', 'lt_stat_val_0_1'])
})

test('非法定位器报 LOCATOR_INVALID', () => {
  const m = buildManifest(deck, deckSchema)
  assert.throws(() => locate(m, {}), (e) => e.code === 'LOCATOR_INVALID')
  assert.throws(() => locate(m, { page: 'x' }), (e) => e.code === 'LOCATOR_INVALID')
})

/* ---------------- 编辑计划 ---------------- */

test('定位 + 补丁 → op 带解析后的 id/path', () => {
  const m = buildManifest(deck, deckSchema)
  const plan = planEdit(m, [{ locate: { page: 1, role: 'title' }, patch: { text: '新标题' } }])
  assert.equal(plan[0].op, 'update')
  assert.equal(plan[0].target.id, 'lt_stat_title_2')
  assert.equal(plan[0].target.path, 'p1/n0')
})

test('applyPlan 纯树改写：改文本 / 改几何 / 删除', () => {
  const m = buildManifest(deck, deckSchema)
  const plan = planEdit(m, [
    { locate: { page: 1, role: 'title' }, patch: { text: '改好的标题' } },
    { locate: 'lt_stat_val_0_0', patch: { box: { x: 80 } } },
  ])
  const { doc, applied, skipped } = applyPlan(deck, plan, deckSchema)
  assert.equal(applied.length, 2)
  assert.equal(skipped.length, 0)
  assert.equal(doc.slides[1].elements[0].content, '改好的标题')
  assert.equal(doc.slides[1].elements[1].left, 80)
  assert.equal(doc.rev, 1)
  // 原文档不变（纯函数）
  assert.equal(deck.slides[1].elements[0].content, '<p>上线 8 周，效率变化</p>')
})

test('applyPlan 找不到目标时记 skipped 而不抛错', () => {
  const m = buildManifest(deck, deckSchema)
  const plan = planEdit(m, [{ locate: 'lt_stat_val_0_1', patch: { text: 'x' } }])
  const moved = structuredClone(deck)
  moved.slides[1].elements = []
  const out = applyPlan(moved, plan, deckSchema)
  assert.equal(out.applied.length, 0)
  assert.equal(out.skipped[0].reason, 'NOT_FOUND')
})

/* ---------------- 校验 ---------------- */

test('校验：重复 ID / 缺 ID / 空页 / 越界 / 文本超长', () => {
  const broken = {
    slides: [
      { id: 's0', elements: [{ id: 'dup', type: 'text', left: 0, top: 0, width: 10, height: 10, content: 'a' }] },
      { id: 's1', elements: [{ id: 'dup', type: 'text', left: 900, top: 540, width: 500, height: 100, content: 'x'.repeat(400) }] },
      { id: 's2', elements: [] },
    ],
  }
  const m = buildManifest(broken, deckSchema)
  const result = validateManifest(m, { pageSize: () => ({ w: 1000, h: 562.5 }), maxChars: 300 })
  assert.equal(result.ok, false)
  const codes = result.issues.map((i) => i.code).sort()
  assert.ok(codes.includes('ID_DUPLICATE'))
  assert.ok(codes.includes('BOX_OUT_OF_PAGE'))
  assert.ok(codes.includes('TEXT_TOO_LONG'))
  assert.ok(codes.includes('PAGE_EMPTY'))
  assert.match(describeIssues(result), /ID_DUPLICATE|BOX_OUT_OF_PAGE/)
})

test('校验通过时 describeIssues 给一句话', () => {
  const m = buildManifest(deck, deckSchema)
  const result = validateManifest(m, { pageSize: () => ({ w: 1000, h: 562.5 }) })
  assert.equal(result.ok, true)
  assert.equal(describeIssues(result), '模型校验通过')
})

/* ---------------- 默认形状通用化（M5：内核不猜业务名词） ---------------- */

test('默认分页只认通用信封：数组 / doc.pages / [doc]，不再猜 slides/deck.slides', () => {
  /* 数组本身即页列表 */
  const arr = [{ id: 'a', elements: [{ id: 'n1', type: 'text', text: '甲' }] }]
  assert.equal(buildManifest(arr).pages.length, 1)
  /* 通用 doc.pages 信封 */
  const pagesDoc = { pages: [{ id: 'p0', elements: [{ id: 'n2', type: 'text', text: '乙' }] }, { id: 'p1', elements: [] }] }
  const m = buildManifest(pagesDoc)
  assert.equal(m.pages.length, 2)
  assert.equal(m.nodes.length, 1)
  /* PPT 形状不再被内核默认解释：无 schema 时 deck 当单页文档 */
  const legacy = buildManifest(deck)
  assert.equal(legacy.pages.length, 1)
  assert.equal(legacy.nodes.length, 0)
  const legacyEnvelope = buildManifest({ deck: { slides: deck.slides } })
  assert.equal(legacyEnvelope.pages.length, 1)
  /* 套件显式传 schema.pages 才恢复 PPT 形状（适配层职责） */
  const m2 = buildManifest(deck, { pages: (d) => d.slides })
  assert.equal(m2.pages.length, 2)
  assert.ok(m2.nodes.length > 0)
})

test('applyPlan 默认分页与 buildManifest 同语义：通用信封可编辑', () => {
  const doc = { pages: [{ id: 'p0', elements: [] }] }
  const m = buildManifest(doc)
  const plan = planEdit(m, [{ op: 'insert', page: 0, node: { id: 'n', type: 'text', text: 'x' } }])
  const out = applyPlan(doc, plan)
  assert.equal(out.applied.length, 1)
  assert.equal(out.doc.pages[0].elements.length, 1)
})

test('applyPlan insert：单对象文档（无 pages 包裹）落默认 [doc] 页', () => {
  /* 旧实现 insert 分支无 [doc] 兜底会 NO_PAGE；统一 defaultPages 后修复。 */
  const doc = { elements: [] }
  const out = applyPlan(doc, [{ op: 'insert', page: 0, index: null, node: { id: 'x' } }])
  assert.equal(out.applied.length, 1)
  assert.equal(out.skipped.length, 0)
  assert.equal(out.doc.elements.length, 1)
})
