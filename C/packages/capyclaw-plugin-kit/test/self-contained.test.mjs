import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  computeDependencyClosure,
  createWorkspaceResolver,
  makeSelfContained,
  selfContainedErrors,
} from '../src/self-contained.mjs'

/** 造一个临时「仓库 + staging」：root/node_modules 放第三方包，packages/ 放工作区包。 */
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-fixture-'))
  const write = (rel, content) => {
    const p = path.join(root, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, content)
  }
  const pkgJson = (obj) => JSON.stringify(obj, null, 2)

  // 工作区包：@capyclaw/dep-b（目录名 capyclaw-dep-b），依赖第三方 dep-c
  write('packages/capyclaw-dep-b/package.json', pkgJson({
    name: '@capyclaw/dep-b', version: '1.0.0', main: 'index.js',
    dependencies: { 'dep-c': '^1.0.0' },
  }))
  write('packages/capyclaw-dep-b/index.js', 'module.exports = "b"\n')

  // 第三方包：dep-c 依赖 dep-d
  write('node_modules/dep-c/package.json', pkgJson({
    name: 'dep-c', version: '1.0.0', main: 'index.js',
    dependencies: { 'dep-d': '^1.0.0' },
  }))
  write('node_modules/dep-c/index.js', 'module.exports = "c"\n')
  write('node_modules/dep-d/package.json', pkgJson({ name: 'dep-d', version: '1.0.0', main: 'index.js' }))
  write('node_modules/dep-d/index.js', 'module.exports = "d"\n')

  // 干扰项：存在但不在依赖图里
  write('node_modules/orphan/package.json', pkgJson({ name: 'orphan', version: '1.0.0' }))

  // staging：一个待自包含的包
  const staging = path.join(root, 'staging')
  fs.mkdirSync(staging, { recursive: true })
  fs.writeFileSync(path.join(staging, 'package.json'), pkgJson({
    name: 'demo', version: '1.0.0', main: 'lib/index.mjs',
    files: ['lib/'],
    dependencies: { '@capyclaw/dep-b': '^1.0.0', 'dep-c': '^1.0.0' },
  }))
  fs.mkdirSync(path.join(staging, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(staging, 'lib', 'index.mjs'), 'export const x = 1\n')

  return { root, staging }
}

test('createWorkspaceResolver：@scope/name 能解析到 packages/<scope>-<name>', () => {
  const { root, staging } = makeFixture()
  try {
    const resolve = createWorkspaceResolver({ root, stagingDir: staging })
    assert.equal(resolve('@capyclaw/dep-b'), path.join(root, 'C/packages', 'capyclaw-dep-b'))
    assert.equal(resolve('dep-c'), path.join(root, 'node_modules', 'dep-c'))
    assert.equal(resolve('not-installed'), null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('computeDependencyClosure：只取可达闭包，孤立包不进', () => {
  const { root, staging } = makeFixture()
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(staging, 'package.json'), 'utf8'))
    const resolve = createWorkspaceResolver({ root, stagingDir: staging })
    const closure = computeDependencyClosure(pkg, resolve)
    assert.deepEqual(closure.present, ['@capyclaw/dep-b', 'dep-c', 'dep-d'])
    assert.deepEqual(closure.missing, [])
    assert.ok(!closure.present.includes('orphan'), '孤立包不应进入闭包')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('computeDependencyClosure：解析不到的依赖记为 missing，不静默丢掉', () => {
  const { root } = makeFixture()
  try {
    const fake = { name: 'x', version: '1.0.0', dependencies: { 'no-such-pkg': '^1.0.0' } }
    const resolve = createWorkspaceResolver({ root, stagingDir: path.join(root, 'empty') })
    const closure = computeDependencyClosure(fake, resolve)
    assert.deepEqual(closure.missing, ['no-such-pkg'])
    assert.deepEqual(closure.present, [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('makeSelfContained：实体化闭包到包内 node_modules 并写 bundledDependencies', () => {
  const { root, staging } = makeFixture()
  try {
    const result = makeSelfContained({ stagingDir: staging, root })
    assert.deepEqual(result.bundled, ['@capyclaw/dep-b', 'dep-c', 'dep-d'])

    for (const name of result.bundled) {
      assert.ok(
        fs.existsSync(path.join(staging, 'node_modules', name, 'package.json')),
        `${name} 应已实体化到包内`,
      )
    }
    // 孤立包不应被带进来
    assert.ok(!fs.existsSync(path.join(staging, 'node_modules', 'orphan')))

    const pkg = JSON.parse(fs.readFileSync(path.join(staging, 'package.json'), 'utf8'))
    assert.deepEqual(pkg.bundledDependencies, result.bundled)
    // 原有字段必须保留：npm 要求依赖图可达才会 bundle
    assert.ok(pkg.dependencies['@capyclaw/dep-b'])
    assert.deepEqual(pkg.files, ['lib/'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('makeSelfContained：幂等（重复调用不再拷贝、清单不变）', () => {
  const { root, staging } = makeFixture()
  try {
    const first = makeSelfContained({ stagingDir: staging, root })
    const second = makeSelfContained({ stagingDir: staging, root })
    assert.deepEqual(second.bundled, first.bundled)
    assert.equal(second.copied, 0, '第二次不应再拷贝文件')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('selfContainedErrors：缺 bundledDependencies 时报错', () => {
  const { root, staging } = makeFixture()
  try {
    const errors = selfContainedErrors({ stagingDir: staging, root })
    assert.ok(errors.some((e) => e.includes('bundledDependencies')), errors.join(' | '))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('selfContainedErrors：自包含后通过；删掉一个实体则重新报错', () => {
  const { root, staging } = makeFixture()
  try {
    makeSelfContained({ stagingDir: staging, root })
    assert.deepEqual(selfContainedErrors({ stagingDir: staging, root }), [])

    fs.rmSync(path.join(staging, 'node_modules', 'dep-d'), { recursive: true, force: true })
    const errors = selfContainedErrors({ stagingDir: staging, root })
    assert.ok(errors.length > 0)
    assert.ok(errors.some((e) => e.includes('dep-d')), errors.join(' | '))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('selfContainedErrors：没有运行时依赖的包天然自包含', () => {
  const { root } = makeFixture()
  try {
    const dir = path.join(root, 'pure')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pure', version: '1.0.0' }))
    assert.deepEqual(selfContainedErrors({ stagingDir: dir, root }), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
