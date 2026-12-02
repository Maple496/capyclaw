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

  // 工作区包：@capyclaw/dep-b（目录名 capyclaw-dep-b，位于 layers），依赖第三方 dep-c
  write('layers/l4-shell/capyclaw-dep-b/package.json', pkgJson({
    name: '@capyclaw/dep-b', version: '1.0.0', main: 'index.js',
    dependencies: { 'dep-c': '^1.0.0' },
  }))
  write('layers/l4-shell/capyclaw-dep-b/index.js', 'module.exports = "b"\n')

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

test('createWorkspaceResolver：@scope/name 能解析到 layers/<layer>/<scope>-<name>', () => {
  const { root, staging } = makeFixture()
  try {
    const resolve = createWorkspaceResolver({ root, stagingDir: staging })
    assert.equal(resolve('@capyclaw/dep-b'), path.join(root, 'layers', 'l4-shell', 'capyclaw-dep-b'))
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

/* ---------- 空壳依赖回归（pptxgenjs 事故）---------- */

function addDistOnlyDep(root) {
  const write = (rel, content) => {
    const p = path.join(root, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, content)
  }
  write('node_modules/dep-dist/package.json', JSON.stringify({
    name: 'dep-dist', version: '1.0.0', main: 'dist/main.cjs.js',
    exports: { '.': { require: './dist/main.cjs.js', import: './dist/main.es.js' } },
  }))
  write('node_modules/dep-dist/dist/main.cjs.js', 'module.exports = 1\n')
  write('node_modules/dep-dist/dist/main.es.js', 'export default 1\n')
  write('node_modules/dep-dist/README.md', 'readme\n')
}

test('只发布 dist/ 的依赖必须连 dist 一起拷：入口文件不在等于空壳', () => {
  const { root, staging } = makeFixture()
  try {
    addDistOnlyDep(root)
    const pkgFile = path.join(staging, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
    pkg.dependencies['dep-dist'] = '^1.0.0'
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2))

    const result = makeSelfContained({ stagingDir: staging, root })
    const entry = path.join(staging, 'node_modules', 'dep-dist', 'dist', 'main.cjs.js')
    assert.ok(fs.existsSync(entry), 'dist 里的入口文件必须被拷进来')
    assert.ok(result.bundled.includes('dep-dist'))
    assert.deepEqual(selfContainedErrors({ stagingDir: staging, root }), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/* ---------- 上游占位包 / 无扩展名入口 回归 ---------- */

test('无扩展名 main 不是空壳（jszip 回归）', () => {
  const { root, staging } = makeFixture()
  try {
    const p = path.join(root, 'node_modules', 'dep-extensionless')
    fs.mkdirSync(path.join(p, 'lib'), { recursive: true })
    fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({
      name: 'dep-extensionless', version: '1.0.0', main: './lib/index',
    }))
    fs.writeFileSync(path.join(p, 'lib', 'index.js'), 'module.exports = 1\n')

    const pkgFile = path.join(staging, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
    pkg.dependencies['dep-extensionless'] = '^1.0.0'
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2))

    makeSelfContained({ stagingDir: staging, root })
    assert.deepEqual(selfContainedErrors({ stagingDir: staging, root }), [],
      'Node 会补 .js 解析 main，拼装闸不能判成空壳')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('上游本身就是占位包（如 npm 的 https）不报空壳、也不反复重拷', () => {
  const { root, staging } = makeFixture()
  try {
    /* 上游 tarball 里只有一个 package.json —— 我们没有丢任何文件。 */
    const src = path.join(root, 'node_modules', 'dep-stub')
    fs.mkdirSync(src, { recursive: true })
    fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({
      name: 'dep-stub', version: '1.0.0', main: 'index.js',
    }))

    const pkgFile = path.join(staging, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
    pkg.dependencies['dep-stub'] = '^1.0.0'
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2))

    const first = makeSelfContained({ stagingDir: staging, root })
    assert.equal(first.repaired, 0)
    assert.ok(fs.existsSync(path.join(staging, 'node_modules', 'dep-stub', 'package.json')), '占位包照实拷贝')
    assert.deepEqual(selfContainedErrors({ stagingDir: staging, root }), [], '忠实复制不算空壳')

    const second = makeSelfContained({ stagingDir: staging, root })
    assert.equal(second.repaired, 0, '第二次不得再删重拷')
    assert.equal(second.copied, 0, '第二次不得重复拷贝')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('历史空壳（有 package.json 没有入口）会被识别并重拷', () => {
  const { root, staging } = makeFixture()
  try {
    addDistOnlyDep(root)
    const pkgFile = path.join(staging, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
    pkg.dependencies['dep-dist'] = '^1.0.0'
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2))

    /* 先正常拼一次，再模拟旧产物：把 dist 删掉，只剩 package.json */
    makeSelfContained({ stagingDir: staging, root })
    const hollow = path.join(staging, 'node_modules', 'dep-dist')
    fs.rmSync(path.join(hollow, 'dist'), { recursive: true, force: true })
    assert.ok(
      selfContainedErrors({ stagingDir: staging, root }).some((e) => e.includes('空壳')),
      '空壳必须被拼装闸报出来',
    )

    const result = makeSelfContained({ stagingDir: staging, root })
    assert.equal(result.repaired, 1)
    assert.ok(fs.existsSync(path.join(hollow, 'dist', 'main.cjs.js')))
    assert.deepEqual(selfContainedErrors({ stagingDir: staging, root }), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
