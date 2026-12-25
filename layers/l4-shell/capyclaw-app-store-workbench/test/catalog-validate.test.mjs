/** 目录校验：必填/形状 → errors；缺建议字段 → warnings；只报告不拦截。自带 catalog.json 必须零 error。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { validateCatalogEntry, validateCatalog, validateCatalogDocument } from '../lib/catalog-validate.mjs'
import { urlApp, TGZ } from './helpers.mjs'

/* 真正齐全的条目：建议字段 + 带校验值的安装包（urlApp 缺省不带 integrity，会多一条 warning）。 */
const full = () => urlApp('demo', {
  engines: { dsh: '^0.3.0' }, permissions: ['subprocess', 'tools'], capabilities: [{ id: 'demo.x', title: 'X' }],
  install: { backend: 'capyclaw-url', package: '@capyclaw/demo', version: '1.0.0', tarball: TGZ('demo', '1.0.0'), bytes: 1000, integrity: 'sha512-abc=' },
})

test('齐全条目：零 error 零 warning', () => {
  const r = validateCatalogEntry(full())
  assert.deepEqual(r, { ok: true, errors: [], warnings: [] })
})

test('缺必填 / 形状错 → errors（不因 warnings 混淆）', () => {
  const r = validateCatalogEntry({ ...full(), id: 'Bad_Id', version: '^1.0.0', install: 'x', permissions: 'subprocess', tags: [1] })
  assert.equal(r.ok, false)
  for (const frag of ['id 只能是', 'version 必须是精确 semver', 'install 必须是对象', 'permissions 必须是数组', 'tags 必须是字符串数组']) {
    assert.ok(r.errors.some((e) => e.includes(frag)), `应报：${frag}\n实际：${r.errors.join(' | ')}`)
  }
})

test('缺建议字段 / 词表外权限 / 无校验值 → warnings', () => {
  const r = validateCatalogEntry(urlApp('demo', { permissions: ['teleport'] }))
  assert.equal(r.ok, true)
  /* urlApp 自带 author/license，所以只缺 engines。 */
  assert.deepEqual(r.warnings.filter((w) => w.startsWith('缺建议字段')), ['缺建议字段 engines'])
  assert.ok(r.warnings.some((w) => w.includes('teleport')))
  assert.ok(r.warnings.some((w) => w.includes('integrity/sha512')), 'tarball 无校验值应提示')
})

test('validateCatalog 只列有问题的条目并计数；validateCatalogDocument 拦文档形状', () => {
  const report = validateCatalog([full(), urlApp('a'), { name: 'no id' }])
  assert.equal(report.entries, 3)
  assert.deepEqual(report.issues.map((i) => i.id), ['a', '(无 id)'])
  assert.ok(report.errorCount > 0 && report.warningCount > 0)
  assert.equal(validateCatalogDocument({ apps: 'x' }).ok, false)
  assert.equal(validateCatalogDocument({ apps: [full()] }).ok, true)
})

test('随包 catalog.json：零 error（warnings 允许——建议字段靠发布流程补齐）', () => {
  const doc = JSON.parse(readFileSync(new URL('../lib/catalog.json', import.meta.url), 'utf8'))
  const { ok, errors, apps } = validateCatalogDocument(doc)
  assert.equal(ok, true, `${errors.join('；')}\n${apps.issues.filter((i) => i.errors.length).map((i) => `${i.id}: ${i.errors.join('；')}`).join('\n')}`)
  assert.ok(apps.entries >= 15)
  /* 占位条目（ink）缺 install 是 warning 不是 error——目录允许先上架后发包（git-desk / translate 占位条目已于 2026-12-21 下架）。 */
  assert.ok(apps.issues.some((i) => i.warnings.some((w) => w.startsWith('缺 install'))), '应把占位条目标成 warning')
  /* 现状基线：记录有多少条缺建议字段，补齐后这个数字应下降——改小它就是把规范落地的进度条。 */
  const missing = (f) => apps.issues.filter((i) => i.warnings.includes(`缺建议字段 ${f}`)).length
  /* 基线（2026-12-21）：本地回退目录 20 条全部缺 engines（在线目录有 6 条带），两份快照已漂移——补齐后把这个数字改小。 */
  assert.ok(missing('engines') <= 20, `engines 缺失条数 ${missing('engines')} 不应比基线更多`)
  assert.ok(missing('permissions') <= apps.entries)
})
