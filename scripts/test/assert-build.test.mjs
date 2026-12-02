import test from 'node:test'
import assert from 'node:assert/strict'
import {
  countHits, assertContains, assertNotContains, replaceExactly, assertFields, assertRendered, applyTransform,
} from '../../tooling/build/lib/assert-build.mjs'

test('countHits：字符串与正则都按字面/全局统计', () => {
  assert.equal(countHits('a-b-a', 'a'), 2)
  assert.equal(countHits('a-b-a', /a/g), 2)
  assert.equal(countHits('a-b-a', /a/), 2)
  assert.equal(countHits('abc', 'z'), 0)
})

test('assertContains 一次报全所有缺失标记', () => {
  assert.throws(() => assertContains('abc', ['a', 'z', 'y'], '内核资产'),
    /内核资产 缺少关键标记：z, y/)
  assert.equal(assertContains('abc', ['a', 'b']), 'abc')
})

test('assertNotContains 命中即失败', () => {
  assert.throws(() => assertNotContains('hello AI', ['AI'], '产物'), /产物 出现禁止标记：AI/)
})

test('replaceExactly：命中数不符即失败（0 处与多处都报）', () => {
  assert.equal(replaceExactly('xAy', 'A', 'B'), 'xBy')
  assert.throws(() => replaceExactly('xay', 'A', 'B', { label: '去 AI' }), /去 AI：预期命中 1 处，实际 0 处/)
  assert.throws(() => replaceExactly('AA', 'A', 'B'), /预期命中 1 处，实际 2 处/)
  assert.equal(replaceExactly('AA', 'A', 'B', { expected: 2 }), 'BB')
})

test('replaceExactly 支持函数替换与正则', () => {
  assert.equal(replaceExactly('v1.2.3', /(\d+)\.(\d+)\.(\d+)/, (m) => 'X' + m), 'vX1.2.3')
})

test('assertFields 报出缺失字段', () => {
  assert.throws(() => assertFields({ ns: 'canvas', pkgName: '' }, ['ns', 'pkgName', 'journalFile'], 'host 配置'),
    /host 配置 缺少字段：pkgName, journalFile/)
  assert.deepEqual(assertFields({ a: 'x' }, ['a']), { a: 'x' })
})

test('assertRendered 拦截 undefined 插值残留', () => {
  const broken = 'export const name = \'undefined-workbench-host\''
  assert.throws(() => assertRendered(broken, { required: ['export const name'], label: 'host.mjs' }),
    /host.mjs 出现禁止标记：undefined/)
  assert.equal(assertRendered('export const name = "x"', { required: ['export const name'] }), 'export const name = "x"')
})

test('applyTransform 按序执行并带步骤标签', () => {
  const out = applyTransform('a', [
    { label: '去换行', run: (s) => s.replace(/\n/g, '') },
    { label: '大写', run: (s) => s.toUpperCase() },
  ])
  assert.equal(out, 'A')
  assert.throws(() => applyTransform('x', [{ label: '坏步骤', run: () => { throw new Error('boom') } }]),
    /\[坏步骤\] boom/)
})
