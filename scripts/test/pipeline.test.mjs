import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { packPlugin } from '@capyclaw/plugin-kit/packaging/pack'
import { writeZipFromDir } from '@capyclaw/plugin-kit/packaging/zip'
import { buildIndex, packSource, pruneSourceZips } from '../../C/tools/capyclaw-plugin-release/lib/index.mjs'
import { classDir } from '../../C/tools/capyclaw-plugin-release/lib/classes.mjs'
import {
  distributionSurface,
  embeddedFromManifests,
  migrateLegacyZips,
  suiteMembers,
  zipPackageName,
} from '../../C/tools/capyclaw-plugin-release/lib/surface.mjs'
import { checkParity } from '../checks/check-publisher-parity.mjs'
import {
  pickOldestByName,
  pickOldPluginZips,
  pickRuntimeJunk,
} from '../release/clean.mjs'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fixturePlugin(dir, { name = '@capyclaw/fixture', version = '1.0.0' } = {}) {
  fs.mkdirSync(path.join(dir, 'skills', 'demo'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name,
    version,
    main: './plugin.mjs',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    files: ['plugin.mjs', 'cordis.patch.yml', 'skills/'],
  }, null, 2))
  fs.writeFileSync(path.join(dir, 'plugin.mjs'), 'export function apply() {}\n')
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), 'plugins: {}\n')
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  fs.writeFileSync(path.join(dir, 'skills', 'demo', 'SKILL.md'), '# demo\n')
  return dir
}

test('分发面：suite 成员算「已内嵌」，自条目 path:"." 不算', () => {
  const suite = {
    name: 'capyclaw-x-suite',
    packages: {
      '@capyclaw/x-workbench': { path: './node_modules/@capyclaw/x-workbench' },
      '@capyclaw/foundation': { path: '../../C/packages/capyclaw-foundation' },
      '@capyclaw/x-suite': { path: '.' },
    },
  }
  assert.deepEqual(suiteMembers(suite), ['@capyclaw/x-workbench', '@capyclaw/foundation'])
  const embedded = embeddedFromManifests([
    { suite: '@capyclaw/x-suite', manifest: suite },
    { suite: '@capyclaw/y-suite', manifest: { packages: { '@capyclaw/foundation': { path: '..' } } } },
  ])
  assert.deepEqual([...embedded.keys()].sort(), ['@capyclaw/foundation', '@capyclaw/x-workbench'])
  assert.deepEqual([...embedded.get('@capyclaw/foundation')].sort(), ['@capyclaw/x-suite', '@capyclaw/y-suite'])

  /* 公共插件把自己的 dsh-suite.json（path: "."）当元数据：它自己永远是可直接消费的。 */
  assert.deepEqual(suiteMembers({ packages: { '@capyclaw/asset-service': { path: '.' } } }), [])
})

test('分发分类：套件=A、被套件组合的成员=C、其余=B', (t) => {
  const root = tempDir(t)
  const out = path.join(root, 'dist')
  const mk = (dirName, pkg, manifest) => {
    const dir = path.join(root, 'pkgs', dirName)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
    if (manifest) fs.writeFileSync(path.join(dir, 'dsh-suite.json'), JSON.stringify(manifest, null, 2))
    return dir
  }
  const suite = mk('x-suite', { name: '@capyclaw/x-suite', version: '1.0.0', dsh: { suite: './dsh-suite.json' } }, {
    name: 'capyclaw-x-suite',
    packages: {
      '@capyclaw/x-workbench': { path: '../x-workbench' },
      '@capyclaw/foundation': { path: '../foundation' },
      '@capyclaw/x-suite': { path: '.' },
    },
  })
  const workbench = mk('x-workbench', { name: '@capyclaw/x-workbench', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } })
  const foundation = mk('foundation', { name: '@capyclaw/foundation', version: '0.1.5', dsh: { bundle: { patch: './cordis.patch.yml' } } })
  const launcher = mk('launcher', { name: '@capyclaw/launcher', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } })

  const surface = distributionSurface({ root, out, plugins: [suite, workbench, foundation, launcher] })
  const cls = Object.fromEntries(surface.plugins.map((entry) => [entry.name, entry.cls]))
  assert.deepEqual(cls, {
    '@capyclaw/x-suite': 'A',
    '@capyclaw/x-workbench': 'C',
    '@capyclaw/foundation': 'C',
    '@capyclaw/launcher': 'B',
  })
  assert.equal(surface.byClass.A.length, 1)
  assert.equal(surface.byClass.B.length, 1)
  assert.equal(surface.byClass.C.length, 2)
})

test('旧布局迁移：dist/plugins 的 zip 按类别搬进 <类>/dist，未知包名留在原地', (t) => {
  const out = tempDir(t)
  const legacy = path.join(out, 'dist', 'plugins')
  fs.mkdirSync(legacy, { recursive: true })
  const makeZip = (name, version) => {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-stage-'))
    fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify({ name, version }))
    writeZipFromDir(staging, path.join(legacy, `${name.replace(/^@[^/]+\//, 'capyclaw-')}-${version}.zip`))
    fs.rmSync(staging, { recursive: true, force: true })
  }
  makeZip('@capyclaw/ppt-suite', '2.5.2')
  makeZip('@capyclaw/ppt-skill-ppt', '2.3.1')
  makeZip('@capyclaw/launchpad', '1.1.3')
  makeZip('@capyclaw/unknown', '1.0.0')

  const surface = {
    plugins: [
      { name: '@capyclaw/ppt-suite', cls: 'A' },
      { name: '@capyclaw/ppt-skill-ppt', cls: 'C' },
      { name: '@capyclaw/launchpad', cls: 'B' },
    ],
  }
  const preview = migrateLegacyZips({ out, surface })
  assert.equal(preview.moved.length, 3)
  assert.ok(fs.existsSync(path.join(legacy, 'capyclaw-ppt-suite-2.5.2.zip')), 'dry-run 不许搬文件')

  const applied = migrateLegacyZips({ out, surface, apply: true })
  assert.equal(applied.moved.length, 3)
  assert.deepEqual(fs.readdirSync(classDir(out, 'A')), ['capyclaw-ppt-suite-2.5.2.zip'])
  assert.deepEqual(fs.readdirSync(classDir(out, 'B')), ['capyclaw-launchpad-1.1.3.zip'])
  assert.deepEqual(fs.readdirSync(classDir(out, 'C')), ['capyclaw-ppt-skill-ppt-2.3.1.zip'])
  assert.deepEqual(fs.readdirSync(legacy), ['capyclaw-unknown-1.0.0.zip'], '无法归类的包必须留在原地')
  assert.deepEqual(applied.unknown, ['@capyclaw/unknown'])
})

test('buildIndex：扫描各类 dist，条目带 class 且 file 指向 <类>/dist', (t) => {
  const out = path.join(tempDir(t), 'dist')
  const add = (cls, name, version) => {
    const dir = classDir(out, cls)
    fs.mkdirSync(dir, { recursive: true })
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-stage-'))
    fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify({ name, version }))
    writeZipFromDir(staging, path.join(dir, `${name.replace(/^@[^/]+\//, '')}-${version}.zip`))
    fs.rmSync(staging, { recursive: true, force: true })
  }
  add('A', '@capyclaw/x-suite', '1.0.0')
  add('B', '@capyclaw/launcher', '1.0.0')
  add('C', '@capyclaw/x-workbench', '1.0.0')

  const index = buildIndex(out)
  const rows = index.plugins.map((entry) => `${entry.class}:${entry.name}:${entry.file}`).sort()
  assert.deepEqual(rows, [
    'A:@capyclaw/x-suite:A/dist/x-suite-1.0.0.zip',
    'B:@capyclaw/launcher:B/dist/launcher-1.0.0.zip',
    'C:@capyclaw/x-workbench:C/dist/x-workbench-1.0.0.zip',
  ])
})

test('zip 包名读取：坏包回退到文件名约定，且不带 scope 的包不被误判', (t) => {
  const dir = tempDir(t)
  const broken = path.join(dir, 'capyclaw-asset-service-0.1.3.zip')
  fs.writeFileSync(broken, 'not a zip')
  assert.equal(zipPackageName(broken), '@capyclaw/asset-service')
  assert.equal(zipPackageName(path.join(dir, 'manual.zip')), null)
})

test('packPlugin 是唯一打包实现：命名与源索引一致（<name>-<version>.zip），且 after-beforeZip 钩子生效', (t) => {
  const src = fixturePlugin(path.join(tempDir(t), 'plugin'))
  const outDir = path.join(tempDir(t), 'out')
  const result = packPlugin({
    srcDir: src,
    outDir,
    beforeZip: (staging) => {
      fs.mkdirSync(path.join(staging, 'node_modules', 'dep'), { recursive: true })
      fs.writeFileSync(path.join(staging, 'node_modules', 'dep', 'index.mjs'), 'export {}\n')
    },
  })
  assert.equal(path.basename(result.outFile), 'capyclaw-fixture-1.0.0.zip')
  assert.ok(result.entries.includes('package.json'))
  assert.ok(result.entries.includes('node_modules/dep/index.mjs'), 'vendor 钩子写入的文件必须进 zip')
  assert.equal(result.files.includes('README.md'), true)
})

test('packSource 只打包源根，并按时间戳保留最新 N 份整源包', (t) => {
  const dist = tempDir(t)
  fs.mkdirSync(path.join(dist, 'dist', 'source'), { recursive: true })
  fs.writeFileSync(path.join(dist, 'index.json'), JSON.stringify({ schema: 1, plugins: [] }))
  for (const stamp of ['20200101-000000', '20200102-000000', '20200103-000000']) {
    fs.writeFileSync(path.join(dist, 'dist', 'source', `dsh-plugin-source-${stamp}.zip`), stamp)
  }
  const result = packSource(dist, { keep: 2 })
  assert.equal(result.pruned.length, 2)
  const remaining = fs.readdirSync(path.join(dist, 'dist', 'source')).sort()
  assert.equal(remaining.length, 2, `保留 2 份，实际 ${remaining.join(', ')}`)
  assert.ok(!remaining.includes('dsh-plugin-source-20200101-000000.zip'), '最旧的一份必须被回收')
  assert.ok(remaining.includes(path.basename(result.outFile)))
})

test('packSource 指定 outFile 时不触发保留策略（显式导出不应删他人文件）', (t) => {
  const dist = tempDir(t)
  fs.mkdirSync(path.join(dist, 'dist', 'source'), { recursive: true })
  fs.writeFileSync(path.join(dist, 'index.json'), JSON.stringify({ schema: 1, plugins: [] }))
  for (const stamp of ['20200101-000000', '20200102-000000']) {
    fs.writeFileSync(path.join(dist, 'dist', 'source', `dsh-plugin-source-${stamp}.zip`), stamp)
  }
  const result = packSource(dist, { outFile: path.join(dist, 'dist', 'source', 'explicit.zip'), keep: 1 })
  assert.deepEqual(result.pruned, [])
  assert.equal(fs.readdirSync(path.join(dist, 'dist', 'source')).length, 3)
})

test('pruneSourceZips 只动 dsh-plugin-source-*.zip，不误删别的 zip', (t) => {
  const dir = tempDir(t)
  for (const name of ['dsh-plugin-source-20200101-000000.zip', 'dsh-plugin-source-20200102-000000.zip', 'manual.zip']) {
    fs.writeFileSync(path.join(dir, name), name)
  }
  const pruned = pruneSourceZips(dir, 1)
  assert.deepEqual(pruned, ['dsh-plugin-source-20200101-000000.zip'])
  assert.ok(fs.existsSync(path.join(dir, 'manual.zip')))
})

test('clean 选择器：verification/source 按名字保留最新、plugins 按包名保留最新版本', () => {
  const runs = ['2026-11-01T00-00-00-aaaa', '2026-11-02T00-00-00-bbbb', '2026-11-03T00-00-00-cccc']
    .map((name) => ({ name }))
  assert.deepEqual(pickOldestByName(runs, 2), ['2026-11-01T00-00-00-aaaa'])
  assert.deepEqual(pickOldestByName(runs, 0), ['2026-11-03T00-00-00-cccc', '2026-11-02T00-00-00-bbbb', '2026-11-01T00-00-00-aaaa'])

  const zips = [
    { name: 'capyclaw-a-1.0.0.zip', mtime: 1 },
    { name: 'capyclaw-a-1.1.0.zip', mtime: 2 },
    { name: 'capyclaw-a-1.2.0.zip', mtime: 3 },
    { name: 'capyclaw-b-0.1.0.zip', mtime: 1 },
    { name: 'capyclaw-a-2.0.0-beta.1.zip', mtime: 4 },
  ]
  assert.deepEqual(pickOldPluginZips(zips, 1), ['capyclaw-a-1.0.0.zip', 'capyclaw-a-1.1.0.zip', 'capyclaw-a-1.2.0.zip'])
  assert.deepEqual(pickOldPluginZips(zips, 2), ['capyclaw-a-1.0.0.zip', 'capyclaw-a-1.1.0.zip'])
})

test('clean 选择器：runtime 保留 bridge 根级 *.json，其余（目录/图片）全清', () => {
  const entries = [
    { name: 'bench-baseline.json', isFile: true },
    { name: 'debug-state', isFile: false },
    { name: 'e2e', isFile: false },
    { name: 'shot.jpg', isFile: true },
    { name: 'notes.txt', isFile: true },
  ]
  assert.deepEqual(pickRuntimeJunk(entries), ['debug-state', 'e2e', 'shot.jpg', 'notes.txt'])
})

test('publisher 与仓内发布工具行为等价（发现集 / 发布闸 / 支撑库清单）', () => {
  const result = checkParity()
  assert.equal(result.ok, true, result.problems.join('\n'))
  assert.ok(result.plugins > 0)
})
