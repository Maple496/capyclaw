import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { versionSatisfies, loadSuiteManifest } from '../src/manifest.mjs'

test('versionSatisfies：caret 对 0.x 按 semver 语义（锁 minor / lock patch）', () => {
  assert.equal(versionSatisfies('^0.2.0', '0.2.5'), true)
  assert.equal(versionSatisfies('^0.2.0', '0.3.0'), false)
  assert.equal(versionSatisfies('^0.2.0', '0.1.9'), false)
  assert.equal(versionSatisfies('^0.0.3', '0.0.3'), true)
  assert.equal(versionSatisfies('^0.0.3', '0.0.4'), false)
  assert.equal(versionSatisfies('^1.2.0', '1.9.0'), true)
  assert.equal(versionSatisfies('^1.2.0', '2.0.0'), false)
  assert.equal(versionSatisfies('~1.2.0', '1.2.9'), true)
  assert.equal(versionSatisfies('~1.2.0', '1.3.0'), false)
  assert.equal(versionSatisfies('>=0.3.0-rc.1', '0.3.0'), true)
  assert.equal(versionSatisfies('^0.3.0', '0.3.0-rc.1'), false, '预发布版本不满足无预发布后缀的范围')
  assert.equal(versionSatisfies('*', '9.9.9'), true)
})

test('loadSuiteManifest：菱形依赖（共享组件）不是循环引用', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-diamond-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (dir, obj) => {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'dsh-suite.json'), JSON.stringify(obj))
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: path.basename(dir), version: '1.0.0' }))
  }
  write(root, { components: ['b', 'c'], packages: {} })
  write(path.join(root, 'b'), { components: ['../d'], packages: {} })
  write(path.join(root, 'c'), { components: ['../d'], packages: {} })
  write(path.join(root, 'd'), { packages: { '@capyclaw/d': { role: 'runtime', version: '1.0.0' } } })
  const loaded = loadSuiteManifest(root)
  assert.ok(loaded.manifest.packages['@capyclaw/d'])
})

test('loadSuiteManifest：真正的循环引用仍然报错', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-cycle-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (dir, obj) => {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'dsh-suite.json'), JSON.stringify(obj))
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: path.basename(dir), version: '1.0.0' }))
  }
  write(root, { components: ['a'] })
  write(path.join(root, 'a'), { components: ['..'] })
  assert.throws(() => loadSuiteManifest(root), /循环引用/)
})
