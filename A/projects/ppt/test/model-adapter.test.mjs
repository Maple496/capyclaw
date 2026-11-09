/**
 * PPT deck 模型适配测试：lt_* 语义 ID → 清单 → 定位 → 审计。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { locate, locateAll } from '@capyclaw/document-workbench/model'

import { auditDeckModel, deckManifest, roleOfElement } from '../src/mcp/tools/model/deck-schema.mjs'

const deck = {
  title: '演示稿',
  slides: [
    {
      id: 'slide_0',
      elements: [
        { id: 'lt_cover_title_0', type: 'text', left: 60, top: 160, width: 880, height: 120, content: '<p>AI 工作流助手</p>' },
        { id: 'lt_cover_sub_0', type: 'text', left: 60, top: 300, width: 880, height: 70, content: '<p>把重复流程交给 AI</p>' },
      ],
    },
    {
      id: 'slide_1',
      elements: [
        { id: 'lt_stat_title_1', type: 'text', left: 60, top: 40, width: 880, height: 60, content: '<p>效率变化</p>' },
        { id: 'lt_stat_val_0_0', type: 'text', left: 60, top: 170, width: 277, height: 140, content: '<p>70%</p>' },
        { id: 'lt_stat_val_0_1', type: 'text', left: 361, top: 170, width: 277, height: 140, content: '<p>3.5x</p>' },
        { id: 'lt_stat_lab_0_1', type: 'text', left: 361, top: 326, width: 250, height: 72, content: '<p>流程平均交付速度</p>' },
      ],
    },
  ],
}

test('lt_* ID → 语义槽位', () => {
  assert.equal(roleOfElement({ id: 'lt_cover_title_0' }), 'title')
  assert.equal(roleOfElement({ id: 'lt_cover_sub_0' }), 'subtitle')
  assert.equal(roleOfElement({ id: 'lt_stat_val_0_1' }), 'value')
  assert.equal(roleOfElement({ id: 'lt_stat_lab_0_1' }), 'label')
  assert.equal(roleOfElement({ id: 'lt_stat_card_0_0' }), 'card')
  assert.equal(roleOfElement({ id: 'lt_cover_line_0' }), 'decoration')
  assert.equal(roleOfElement({ id: 'mcp_t_1', type: 'text' }), 'body')
  assert.equal(roleOfElement({ id: '', type: 'chart' }), 'chart')
})

test('一次读拿到 2 页 6 元素，带几何与纯文本', () => {
  const manifest = deckManifest(deck)
  assert.equal(manifest.pages.length, 2)
  assert.equal(manifest.nodes.length, 6)
  const value = manifest.byId.get('lt_stat_val_0_1')
  assert.equal(value.role, 'value')
  assert.deepEqual(value.box, { x: 361, y: 170, w: 277, h: 140 })
  assert.equal(value.text, '3.5x')
})

test('按 page + role 精确定位：这就是 ppt 快路径的通用形态', () => {
  const manifest = deckManifest(deck)
  assert.equal(locate(manifest, { page: 1, role: 'title' }).id, 'lt_stat_title_1')
  assert.equal(locate(manifest, { page: 1, role: 'label' }).id, 'lt_stat_lab_0_1')
  assert.deepEqual(
    locateAll(manifest, { page: 1, role: 'value' }).map((n) => n.id),
    ['lt_stat_val_0_0', 'lt_stat_val_0_1'],
  )
  assert.throws(() => locate(manifest, { role: 'value' }), (error) => error.code === 'LOCATOR_AMBIGUOUS')
})

test('模型审计：重复 ID / 空页 / 越界 都能抓出来', () => {
  const broken = structuredClone(deck)
  broken.slides[1].elements[1].id = 'lt_stat_title_1' // 重复 ID
  broken.slides[1].elements[2].left = 900          // 越界（900+277 > 1000）
  broken.slides.push({ id: 'slide_2', elements: [] })

  const result = auditDeckModel(broken)
  const rules = result.findings.map((f) => f.rule)
  assert.ok(rules.includes('id-duplicate'))
  assert.ok(rules.includes('box-out-of-page'))
  assert.ok(rules.includes('page-empty'))
  assert.equal(result.ok, false, '重复 ID 是 blocking')
})

test('健康 deck 模型审计通过', () => {
  const result = auditDeckModel(deck)
  assert.equal(result.ok, true)
  assert.deepEqual(result.findings, [])
})
