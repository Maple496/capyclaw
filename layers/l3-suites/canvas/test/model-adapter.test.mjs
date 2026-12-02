/**
 * Canvas 文档模型适配测试：三区投影、槽位推断、重复文案审计。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeFindings, locate } from '@capyclaw/document-workbench/model'

import { auditDocModel, docManifest, docSchema, roleOfElement, textOfElement } from '../src/mcp/tools/model/doc-schema.mjs'
import { auditDoc } from '../src/core/audit.js'

const sample = {
  header: [],
  main: [
    { value: '', type: 'title', level: 'first', valueList: [{ value: '文档标题' }] },
    { value: '\n正文第一段，内容足够长以便参与重复文案检测。' },
    { value: '', type: 'title', level: 'second', valueList: [{ value: '章节甲' }] },
    { value: '\n• 要点一' },
    { value: '\n正文第一段，内容足够长以便参与重复文案检测。' },
  ],
  footer: [],
}

test('三区投影成三“页”，页 ID 就是区名', () => {
  const manifest = docManifest(sample)
  assert.deepEqual(manifest.pages.map((p) => p.id), ['header', 'main', 'footer'])
  assert.equal(manifest.pages[1].count, 5)
  assert.equal(manifest.pages[0].count, 0)
})

test('槽位推断：一级标题 title / 二级 heading / 正文 body / 空行 blank', () => {
  const manifest = docManifest(sample)
  const roles = manifest.nodes.filter((n) => n.page === 1).map((n) => n.role)
  assert.deepEqual(roles, ['title', 'body', 'heading', 'body', 'body'])
  assert.equal(roleOfElement({ value: '\n' }), 'blank')
})

test('title 元素的文本来自 valueList', () => {
  assert.equal(textOfElement({ type: 'title', valueList: [{ value: '标' }, { value: '题' }] }), '标题')
  assert.equal(textOfElement({ value: '\n正文' }), '正文')
})

test('路径寻址可用：p1/n1 命中正文第一段', () => {
  const manifest = docManifest(sample)
  const node = locate(manifest, { path: 'p1/n1' })
  assert.match(node.text, /正文第一段/)
})

test('模型审计抓出重复文案，且不把空区当 blocking', () => {
  const model = auditDocModel(sample)
  const rules = model.findings.map((f) => f.rule)
  assert.ok(rules.includes('text-duplicate'))
  assert.ok(!rules.includes('page-empty'), 'header/footer 天然为空，不应报空页')
  assert.equal(model.ok, true)
})

test('mergeFindings：领域审计与模型审计合并，blocking 拉低整体 ok', () => {
  const domain = auditDoc(sample)
  const model = { ok: false, findings: [{ level: 'blocking', rule: 'id-duplicate', message: 'x', hint: '' }] }
  const merged = mergeFindings(domain, model)
  assert.equal(merged.findings.length, domain.findings.length + 1)
  assert.equal(merged.ok, false)
  assert.equal(merged.words, domain.words, '其余字段保持不动')
})

test('schema 适配函数齐备（供 buildManifest 直接使用）', () => {
  for (const key of ['pages', 'pageId', 'nodes', 'nodeId', 'nodeType', 'role', 'box', 'text']) {
    assert.equal(typeof docSchema[key], 'function', `缺少 ${key}`)
  }
})
