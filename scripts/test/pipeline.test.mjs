import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { packPlugin } from '@capyclaw/plugin-kit/packaging/pack'
import { packSource, pruneSourceZips } from '../../tools/capyclaw-plugin-release/lib/index.mjs'
import { checkParity } from '../check-publisher-parity.mjs'
import {
  pickOldestByName,
  pickOldPluginZips,
  pickRuntimeJunk,
} from '../clean.mjs'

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
  const dist = path.join(tempDir(t), 'dist')
  fs.mkdirSync(path.join(dist, 'plugins'), { recursive: true })
  fs.mkdirSync(path.join(dist, 'source'), { recursive: true })
  fs.writeFileSync(path.join(dist, 'index.json'), JSON.stringify({ schema: 1, plugins: [] }))
  for (const stamp of ['20200101-000000', '20200102-000000', '20200103-000000']) {
    fs.writeFileSync(path.join(dist, 'source', `dsh-plugin-source-${stamp}.zip`), stamp)
  }
  const result = packSource(dist, { keep: 2 })
  assert.equal(result.pruned.length, 2)
  const remaining = fs.readdirSync(path.join(dist, 'source')).sort()
  assert.equal(remaining.length, 2, `保留 2 份，实际 ${remaining.join(', ')}`)
  assert.ok(!remaining.includes('dsh-plugin-source-20200101-000000.zip'), '最旧的一份必须被回收')
  assert.ok(remaining.includes(path.basename(result.outFile)))
})

test('packSource 指定 outFile 时不触发保留策略（显式导出不应删他人文件）', (t) => {
  const dist = path.join(tempDir(t), 'dist')
  fs.mkdirSync(path.join(dist, 'plugins'), { recursive: true })
  fs.mkdirSync(path.join(dist, 'source'), { recursive: true })
  fs.writeFileSync(path.join(dist, 'index.json'), JSON.stringify({ schema: 1, plugins: [] }))
  for (const stamp of ['20200101-000000', '20200102-000000']) {
    fs.writeFileSync(path.join(dist, 'source', `dsh-plugin-source-${stamp}.zip`), stamp)
  }
  const result = packSource(dist, { outFile: path.join(dist, 'source', 'explicit.zip'), keep: 1 })
  assert.deepEqual(result.pruned, [])
  assert.equal(fs.readdirSync(path.join(dist, 'source')).length, 3)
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
