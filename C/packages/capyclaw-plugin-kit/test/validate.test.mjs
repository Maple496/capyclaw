import test from 'node:test'
import assert from 'node:assert/strict'

import { validateToolArguments } from '../src/tools/validate.mjs'

const tool = (inputSchema) => ({ name: 't', inputSchema })
const errs = (schema, args) => validateToolArguments(tool(schema), args).errors

/* ---- B 轴 P0-3：漏写 type:'object' 不再静默跳过 required/多余键/子属性 ---- */

test('P0-3 有 properties+required 但无 type → 必填缺失被拦截', () => {
  const schema = { properties: { a: { type: 'string' } }, required: ['a'] }
  assert.ok(errs(schema, {}).some((e) => e.includes('a') && e.includes('必填')))
  assert.deepEqual(errs(schema, { a: 'x' }), [])
})

test('P0-3 有 properties 但无 type + additionalProperties:false → 多余键被拦截', () => {
  const schema = { properties: { a: { type: 'string' } }, additionalProperties: false }
  assert.ok(errs(schema, { a: 'x', rogue: 1 }).some((e) => e.includes('rogue')))
  assert.deepEqual(errs(schema, { a: 'x' }), [])
})

test('P0-3 有 properties 但无 type → 子属性类型校验生效', () => {
  const schema = { properties: { n: { type: 'number' } } }
  assert.ok(errs(schema, { n: 'not-a-number' }).some((e) => e.includes('n')))
  assert.deepEqual(errs(schema, { n: 3 }), [])
})

test('P0-3 只有 required（无 properties/无 type）→ 必填仍生效', () => {
  const schema = { required: ['a'] }
  assert.ok(errs(schema, {}).some((e) => e.includes('必填')))
})

test('P0-3 显式 type:object 行为不变', () => {
  const schema = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false }
  assert.ok(errs(schema, {}).length > 0)
  assert.ok(errs(schema, { a: 'x', b: 1 }).length > 0)
  assert.deepEqual(errs(schema, { a: 'x' }), [])
})

/* ---- B 轴 P0-4：声明的约束真的被执行（声明=行为） ---- */

test('P0-4 minimum/maximum 生效', () => {
  const schema = { type: 'number', minimum: 0, maximum: 10 }
  assert.ok(errs(schema, -1).some((e) => e.includes('不得小于')))
  assert.ok(errs(schema, 11).some((e) => e.includes('不得大于')))
  assert.deepEqual(errs(schema, 5), [])
  assert.deepEqual(errs(schema, 0), [])
  assert.deepEqual(errs(schema, 10), [])
})

test('P0-4 exclusiveMinimum/exclusiveMaximum 边界', () => {
  const schema = { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 10 }
  assert.ok(errs(schema, 0).length > 0)
  assert.ok(errs(schema, 10).length > 0)
  assert.deepEqual(errs(schema, 5), [])
})

test('P0-4 minLength/pattern 生效', () => {
  const schema = { type: 'string', minLength: 3, pattern: '^[a-z]+$' }
  assert.ok(errs(schema, 'ab').some((e) => e.includes('最小长度')))
  assert.ok(errs(schema, 'ABC').some((e) => e.includes('格式')))
  assert.deepEqual(errs(schema, 'abc'), [])
})

test('P0-4 minItems 生效', () => {
  const schema = { type: 'array', minItems: 2, items: { type: 'number' } }
  assert.ok(errs(schema, [1]).some((e) => e.includes('至少')))
  assert.deepEqual(errs(schema, [1, 2]), [])
})

test('P0-4 约束不依赖显式 type（按运行时值类型执行）', () => {
  assert.ok(errs({ minimum: 0 }, -1).length > 0)
  assert.ok(errs({ pattern: '^a' }, 'zzz').length > 0)
  assert.ok(errs({ minLength: 2 }, 'a').length > 0)
})

test('P0-4 default 注入：缺失键补默认值，且满足 required', () => {
  const schema = { properties: { mode: { type: 'string', default: 'fast' } }, required: ['mode'] }
  const args = {}
  const result = validateToolArguments(tool(schema), args)
  assert.deepEqual(result.errors, [])
  assert.equal(args.mode, 'fast')
})

test('P0-4 default 不覆盖显式传入的值', () => {
  const schema = { properties: { mode: { type: 'string', default: 'fast' } } }
  const args = { mode: 'slow' }
  validateToolArguments(tool(schema), args)
  assert.equal(args.mode, 'slow')
})

/* ---- 既有语义保持 ---- */

test('类型不符仍短路；enum/anyOf 行为不变', () => {
  assert.ok(errs({ type: 'number' }, 'x').some((e) => e.includes('应为 number')))
  assert.ok(errs({ enum: ['a', 'b'] }, 'c').length > 0)
  assert.deepEqual(errs({ anyOf: [{ type: 'string' }, { type: 'number' }] }, 3), [])
  assert.ok(errs({ anyOf: [{ type: 'string' }, { type: 'number' }] }, true).length > 0)
})