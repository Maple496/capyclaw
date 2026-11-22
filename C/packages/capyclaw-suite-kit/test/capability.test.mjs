/**
 * 统一能力描述符单测（docs/suite-interop-standard.md §A.4/§B.6）。
 * 跑法：node --test test/*.test.mjs（纯函数，无外部依赖）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONTROL_MODES, TYPE_VOCAB, envelopeTypeFor, typeMatches,
  normalizeCapabilityDescriptor, validateCapabilityDescriptor, validateCapabilityCatalog,
  fromContractTool, canConsume, findProducers,
} from '../src/capability.mjs'

/* 标准 §A.4 的两个范例描述符 */
const pptExport = {
  name: 'ppt.export', controlMode: 'interface', kind: 'write', capability: 'artifact.export',
  consumes: ['artifact:deck'], produces: ['artifact:file/pptx'],
  auth: null, risk: 'low', confirm: false, inputSchema: { type: 'object' },
}
const biliPublish = {
  name: 'bilibili.publish', controlMode: 'browser', kind: 'write', capability: 'external.publish',
  consumes: ['artifact:file/*', 'meta:title', 'meta:desc'], produces: ['result:url'],
  auth: 'bilibili:login', risk: 'high', confirm: true,
}

test('标准范例：interface 导出 / browser 发布 均合法', () => {
  assert.equal(validateCapabilityDescriptor(pptExport).ok, true)
  assert.equal(validateCapabilityDescriptor(biliPublish).ok, true)
  // 真实契约存在第三类 kind:control（会话/导航控制，如 browser_tabs/ppt_history）
  assert.equal(validateCapabilityDescriptor({ ...pptExport, kind: 'control' }).ok, true)
})

test('risk:high 强制 confirm:true（不可逆外部动作的信任闸）', () => {
  const r = validateCapabilityDescriptor({ ...biliPublish, confirm: false })
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('confirm:true')))
})

test('controlMode/kind/capability 非法值被拒', () => {
  for (const patch of [{ controlMode: 'magic' }, { kind: 'execute' }, { capability: '' }, { name: '' }]) {
    assert.equal(validateCapabilityDescriptor({ ...pptExport, ...patch }).ok, false, JSON.stringify(patch))
  }
  assert.deepEqual([...CONTROL_MODES], ['interface', 'browser'])
})

test('类型词条：格式非法/通配位置错 → error；词表外 → 仅 warning（词表可扩展）', () => {
  assert.equal(validateCapabilityDescriptor({ ...pptExport, produces: ['pptx'] }).ok, false)
  assert.equal(validateCapabilityDescriptor({ ...pptExport, produces: ['artifact:* /x'] }).ok, false)
  assert.equal(validateCapabilityDescriptor({ ...pptExport, produces: ['artifact:*/pptx'] }).ok, false)
  const r = validateCapabilityDescriptor({ ...pptExport, produces: ['artifact:file/epub'] })
  assert.equal(r.ok, true)
  assert.ok(r.warnings.some((w) => w.includes('artifact:file/epub')))
})

test('typeMatches：精确 + 结尾 /* 前缀通配', () => {
  assert.equal(typeMatches('artifact:file/pptx', 'artifact:file/pptx'), true)
  assert.equal(typeMatches('artifact:file/*', 'artifact:file/pptx'), true)
  assert.equal(typeMatches('artifact:file/*', 'artifact:image/png'), false)
  assert.equal(typeMatches('artifact:file/pptx', 'artifact:file/pdf'), false)
})

test('surface 双模态：embeddable 必须给同源 embedPath', () => {
  const base = { ...pptExport, surface: { standalone: true, embeddable: true } }
  assert.equal(validateCapabilityDescriptor(base).ok, false)
  const ok = validateCapabilityDescriptor({ ...base, surface: { ...base.surface, embedPath: '/capyclaw/ppt' } })
  assert.equal(ok.ok, true)
  assert.equal(validateCapabilityDescriptor({ ...base, surface: { embeddable: false, embedPath: 'capyclaw/ppt' } }).ok, false)
})

test('normalize 缺省：consumes/produces 空数组、auth null、risk low、surface 独立', () => {
  const d = normalizeCapabilityDescriptor({ name: 'x.y', controlMode: 'interface', kind: 'read', capability: 'probe' })
  assert.deepEqual(d.consumes, [])
  assert.deepEqual(d.produces, [])
  assert.equal(d.auth, null)
  assert.equal(d.risk, 'low')
  assert.equal(d.confirm, false)
  assert.deepEqual(d.surface, { standalone: true, embeddable: false })
})

test('fromContractTool：browser 缺省 auth=browser:session，interface 缺省 auth=null', () => {
  const tool = { name: 'browser_upload', kind: 'write', since: '1.3.0', capability: 'interaction', inputSchema: { type: 'object' } }
  const b = fromContractTool(tool, { suite: 'browser', controlMode: 'browser' })
  assert.equal(b.auth, 'browser:session')
  assert.equal(b.controlMode, 'browser')
  assert.equal(validateCapabilityDescriptor(b).ok, true)
  const i = fromContractTool({ ...tool, name: 'ppt_export_pptx' }, { suite: 'ppt', controlMode: 'interface', produces: ['artifact:file/pptx'] })
  assert.equal(i.auth, null)
  assert.deepEqual(i.produces, ['artifact:file/pptx'])
})

test('目录校验：name 全局唯一', () => {
  assert.equal(validateCapabilityCatalog([pptExport, biliPublish]).ok, true)
  const dup = validateCapabilityCatalog([pptExport, { ...pptExport }])
  assert.equal(dup.ok, false)
  assert.ok(dup.errors.some((e) => e.includes('重复')))
})

test('链式匹配：ppt.export → bilibili.publish 按类型衔接，不认套件', () => {
  const catalog = [pptExport, biliPublish]
  const producers = findProducers(catalog, 'artifact:file/pptx')
  assert.deepEqual(producers.map((d) => d.name), ['ppt.export'])
  // 导出产物 + 元数据齐备 → 发布可消费
  assert.equal(canConsume(biliPublish, ['artifact:file/pptx', 'meta:title', 'meta:desc']), true)
  // 缺元数据 → 不可消费（编排器需先补 meta 步骤）
  assert.equal(canConsume(biliPublish, ['artifact:file/pptx']), false)
  // 空 consumes 恒真（如 browser 采集类能力）
  assert.equal(canConsume({ consumes: [] }, []), true)
})

test('类型词表 → 信封短类型映射；逻辑文档无 raw 映射', () => {
  assert.equal(envelopeTypeFor('artifact:file/pptx'), 'pptx')
  assert.equal(envelopeTypeFor('artifact:image/png'), 'image')
  assert.equal(envelopeTypeFor('artifact:text/markdown'), 'markdown')
  assert.equal(envelopeTypeFor('artifact:deck'), null)
  assert.ok(TYPE_VOCAB.includes('result:url'))
})
