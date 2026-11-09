/**
 * 拖拽发布的纯逻辑单测：版本规划、包根识别、路径归一化。
 * 不碰网络（readPublished/publishStage 不在这里测），不碰文件系统之外的宿主。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { bumpPatch, compareVersions, maxVersion, parseVersion, planVersion } from '../../../official/capyclaw-publisher/server/drop.mjs'
import { inspectArchive, safeRelative } from '../../../official/capyclaw-publisher/server/archive.mjs'

const pkgEntry = (dir, manifest) => ({
  path: dir ? `${dir}/package.json` : 'package.json',
  data: Buffer.from(JSON.stringify(manifest), 'utf8'),
})

test('parseVersion：只接受 x.y.z 形态', () => {
  assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3, prerelease: '' })
  assert.equal(parseVersion('1.2.3-rc.1').prerelease, 'rc.1')
  assert.equal(parseVersion('1.2'), null)
  assert.equal(parseVersion('v1.2.3'), null)
})

test('compareVersions：按三段比较，预发布段忽略', () => {
  assert.equal(compareVersions('0.1.2', '0.1.1'), 1)
  assert.equal(compareVersions('0.1.1', '0.1.1'), 0)
  assert.equal(compareVersions('1.0.0', '0.9.9'), 1)
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), 0)
  assert.equal(compareVersions('bogus', '1.0.0'), 0)
})

test('bumpPatch：补丁位 +1 并丢掉预发布段', () => {
  assert.equal(bumpPatch('0.1.1'), '0.1.2')
  assert.equal(bumpPatch('1.0.0-rc.1'), '1.0.1')
  assert.throws(() => bumpPatch('nope'))
})

test('maxVersion：忽略非法版本', () => {
  assert.equal(maxVersion(['0.1.0', '0.10.0', '0.9.9']), '0.10.0')
  assert.equal(maxVersion(['bogus']), null)
})

test('planVersion：首次发布按包内版本', () => {
  const plan = planVersion('0.1.0', { versions: [], latest: null })
  assert.equal(plan.mode, 'first')
  assert.equal(plan.version, '0.1.0')
  assert.equal(plan.latest, null)
})

test('planVersion：包内版本更新时直接发', () => {
  const plan = planVersion('0.2.0', { versions: ['0.1.9'], latest: '0.1.9' })
  assert.equal(plan.mode, 'ahead')
  assert.equal(plan.version, '0.2.0')
})

test('planVersion：同版本或更旧时 patch +1（否则 npm 拒发）', () => {
  const same = planVersion('0.1.1', { versions: ['0.1.0', '0.1.1'], latest: '0.1.1' })
  assert.equal(same.mode, 'bump')
  assert.equal(same.version, '0.1.2')

  const older = planVersion('0.0.9', { versions: ['0.1.0', '0.1.1'], latest: '0.1.1' })
  assert.equal(older.version, '0.1.2')
})

test('planVersion：缺 dist-tags 时回退到最大版本', () => {
  const plan = planVersion('0.1.1', { versions: ['0.1.0', '0.1.1'], latest: null })
  assert.equal(plan.mode, 'bump')
  assert.equal(plan.latest, '0.1.1')
  assert.equal(plan.version, '0.1.2')
})

test('inspectArchive：取最浅的 package.json，优先 dsh.bundle 那个', () => {
  const entries = [
    { path: 'README.md', data: Buffer.from('# x') },
    pkgEntry('', { name: '@capyclaw/a', version: '0.1.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }),
    pkgEntry('nested', { name: '@capyclaw/a', version: '9.9.9' }),
  ]
  const fact = inspectArchive(entries)
  assert.equal(fact.dir, '')
  assert.equal(fact.name, '@capyclaw/a')
  assert.equal(fact.version, '0.1.0')
})

test('inspectArchive：单层目录包裹（zip -r 的常见形态）', () => {
  const fact = inspectArchive([
    pkgEntry('capyclaw-x-0.1.0', { name: 'capyclaw-x', version: '0.2.0' }),
  ])
  assert.equal(fact.dir, 'capyclaw-x-0.1.0')
  assert.equal(fact.version, '0.2.0')
})

test('inspectArchive：没有 name 的 package.json 不算包；没有包时报错', () => {
  assert.throws(
    () => inspectArchive([pkgEntry('', { version: '0.1.0' })]),
    /没有找到带 name 的 package.json/,
  )
  assert.throws(() => inspectArchive([{ path: 'index.js', data: Buffer.from('') }]), /没有找到带 name 的 package\.json/)
})

test('inspectArchive：缺 version 直接拒绝（无法比对 npm 版本）', () => {
  assert.throws(
    () => inspectArchive([pkgEntry('', { name: 'x' })]),
    /缺少 version/,
  )
})

test('safeRelative：拒绝穿越、绝对路径与盘符', () => {
  assert.equal(safeRelative('a/b.js'), 'a/b.js')
  assert.equal(safeRelative('a\\b.js'), 'a/b.js')
  assert.equal(safeRelative('/abs/b.js'), 'abs/b.js')
  assert.equal(safeRelative('../evil.js'), undefined)
  assert.equal(safeRelative('a/../../evil.js'), undefined)
  assert.equal(safeRelative('C:/evil.js'), undefined)
  assert.equal(safeRelative('a\0b'), undefined)
  assert.equal(safeRelative(''), undefined)
})
