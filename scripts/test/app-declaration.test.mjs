/**
 * App 声明契约测试（2026-12-06）。
 *
 * 钉住一条形状：**「有哪些 app」只有一个来源——各 app 目录里的 `capyclaw.app.json`**。
 *
 * 为什么需要它：`tooling/build/check-app-standard.mjs` 的 R1 只校验「已注册的 app 形状对不对」，
 * 它看不见「磁盘上有、但没被注册」的目录（那是 R1 完备性扫描管的）。而注册表本身
 * 一度是手写清单，漏登记 = 静默不构建、不拼装、不发布，闸仍全绿。
 *
 * 这里用「集合相等」而不是「包含」：多注册（声明指向不存在的目录）、少注册（目录有
 * 声明却没进 APPS）都必须失败。开发中还踩过一次 `if (result.errors)` 把空数组当真值的
 * 静默跳过——那种 bug 的表现正是「APPS 变空、闸仍绿」，所以这条断言必须有。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { APP_DECLARATION, APPS, discoverApps, validateDeclaration } from '../../tooling/build/apps.mjs'
import { surfaceLiterals, workbenchLiteralIssues } from '../../tooling/build/lib/app-shape.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SUITES = path.join(ROOT, 'layers/l3-suites')

/** 磁盘上真正带声明的目录名（不经过 apps.mjs，独立扫一遍）。 */
function declaredDirs() {
  return fs.readdirSync(SUITES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(SUITES, name, APP_DECLARATION)))
    .sort()
}

test('APPS 与磁盘上的声明集合完全一致（不多不少）', () => {
  /* 两侧取同一瞬的快照，中间不隔 await：并行的 app-scaffold 契约测试会在 layers/l3-suites 下
     生成再删除探针 app，若一侧用模块加载时缓存的 APPS、另一侧到测试时才扫磁盘，可能各看到一边。 */
  const registry = discoverApps().map((app) => app.id).sort()
  const disk = declaredDirs()
  assert.deepEqual(registry, disk, '注册表必须恰好是「有 capyclaw.app.json 的目录」这个集合')
  assert.ok(registry.length > 0, 'APPS 不能为空：空表说明发现逻辑把合法声明都跳过了')
})

test('每条声明都指向真实目录，且 kind 与磁盘形状一致', () => {
  for (const app of APPS) {
    const dir = path.join(ROOT, app.dir)
    assert.ok(fs.existsSync(path.join(dir, APP_DECLARATION)), `${app.id}: 声明文件必须存在`)
    assert.equal(path.basename(app.dir), app.id, `${app.id}: id 与目录名必须一致`)
    if (app.kind === 'direct') {
      assert.ok(fs.existsSync(path.join(dir, 'dsh-suite.json')), `${app.id}: direct 必须有手写清单`)
      assert.equal(app.suite, undefined, `${app.id}: direct 不写 suite`)
    } else {
      assert.ok(app.suite, `${app.id}: bridge 必须写 suite`)
      assert.ok(fs.existsSync(path.join(dir, 'build', 'build-plugin.mjs')), `${app.id}: bridge 必须有构建声明`)
    }
  }
})

test('声明里的 surface 与清单里的 runtime 成员一致（清单存在时）', () => {
  let checked = 0
  for (const app of APPS) {
    const suiteDir = app.kind === 'direct'
      ? path.join(ROOT, app.dir)
      : path.join(ROOT, app.dir, 'artifacts', 'plugin', app.suite)
    const manifestFile = path.join(suiteDir, 'dsh-suite.json')
    /* bridge 未构建时没有清单——跳过而不是失败：构建由 check:assemble 管。 */
    if (!fs.existsSync(manifestFile)) continue
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    /* 清单成员的形态：packages 是「包名 → 条目」的对象，表面是其中 role='runtime' 的那一个。 */
    const runtime = Object.entries(manifest.packages || {})
      .filter(([, entry]) => entry && entry.role === 'runtime')
      .map(([name]) => name)
    assert.deepEqual(runtime, [app.surface], `${app.id}: 清单里的 runtime 成员应恰好是声明的 surface`)
    checked += 1
  }
  assert.ok(checked > 0, '至少校验到一个 app 的清单（否则说明路径解析全错了）')
})

test('合法的最小声明：order 缺省 1000', () => {
  const result = validateDeclaration(
    'demo',
    { kind: 'direct', title: '演示', surface: '@capyclaw/demo-workbench' },
    { hasManifest: true, hasBuildPlugin: false },
  )
  assert.deepEqual(result.errors, [])
  assert.equal(result.app.order, 1000)
  assert.equal(result.app.id, 'demo')
  assert.deepEqual(result.app.requiredPublicPackages, [])
})

test('非法声明一次报全，且每条都指向该声明文件', () => {
  const result = validateDeclaration(
    'bad',
    {
      kind: 'direct', title: '', surface: 'not-a-package', order: 'high', bogus: 1,
    },
    { hasManifest: true, hasBuildPlugin: false },
  )
  assert.equal(result.app, undefined)
  assert.equal(result.errors.length, 4, '未知字段 / 空 title / 坏 surface / 非数字 order 应各自报一条')
  for (const message of result.errors) {
    assert.match(message, /^layers\/l3-suites\/bad\/capyclaw\.app\.json: /)
  }
  assert.ok(result.errors.some((one) => one.includes('未知字段 bogus')))
  assert.ok(result.errors.some((one) => one.includes('title')))
  assert.ok(result.errors.some((one) => one.includes('surface')))
  assert.ok(result.errors.some((one) => one.includes('order')))
})

test('kind 与磁盘形状不一致必须报错', () => {
  const directWithoutManifest = validateDeclaration(
    'x', { kind: 'direct', title: 'T', surface: '@a/b' }, { hasManifest: false, hasBuildPlugin: false },
  )
  assert.ok(directWithoutManifest.errors.some((one) => one.includes('必须有 dsh-suite.json')))

  const directWithSuite = validateDeclaration(
    'x', { kind: 'direct', title: 'T', surface: '@a/b', suite: 'nope' }, { hasManifest: true, hasBuildPlugin: false },
  )
  assert.ok(directWithSuite.errors.some((one) => one.includes('direct app 不写 suite')))

  const bridgeWithoutSuite = validateDeclaration(
    'x', { kind: 'bridge', title: 'T', surface: '@a/b' }, { hasManifest: false, hasBuildPlugin: true },
  )
  assert.ok(bridgeWithoutSuite.errors.some((one) => one.includes('必须写 suite')))

  const bridgeWithoutPlugin = validateDeclaration(
    'x', { kind: 'bridge', title: 'T', surface: '@a/b', suite: 's' }, { hasManifest: false, hasBuildPlugin: false },
  )
  assert.ok(bridgeWithoutPlugin.errors.some((one) => one.includes('build/build-plugin.mjs')))
})

test('id 与目录名不一致、kind 非法、非对象都必须报错', () => {
  const idMismatch = validateDeclaration(
    'x', { id: 'y', kind: 'direct', title: 'T', surface: '@a/b' }, { hasManifest: true, hasBuildPlugin: false },
  )
  assert.ok(idMismatch.errors.some((one) => one.includes('与目录名 x 不一致')))

  const badKind = validateDeclaration(
    'x', { kind: 'plugin', title: 'T', surface: '@a/b' }, { hasManifest: true, hasBuildPlugin: false },
  )
  assert.ok(badKind.errors.some((one) => one.includes('kind 必须是 direct 或 bridge')))

  for (const raw of [null, [], 'x', 3]) {
    const result = validateDeclaration('x', raw, { hasManifest: true, hasBuildPlugin: false })
    assert.deepEqual(result.errors, ['layers/l3-suites/x/capyclaw.app.json: 必须是一个 JSON 对象'])
  }
})

test('可选字段的类型也要拦（requiredPublicPackages / hasTools）', () => {
  const badList = validateDeclaration(
    'x',
    { kind: 'bridge', title: 'T', surface: '@a/b', suite: 's', requiredPublicPackages: 'nope' },
    { hasManifest: false, hasBuildPlugin: true },
  )
  assert.ok(badList.errors.some((one) => one.includes('requiredPublicPackages 必须是字符串数组')))

  const badFlag = validateDeclaration(
    'x', { kind: 'direct', title: 'T', surface: '@a/b', hasTools: 'no' }, { hasManifest: true, hasBuildPlugin: false },
  )
  assert.ok(badFlag.errors.some((one) => one.includes('hasTools 必须是布尔值')))
})

/* ── R9 字面量核对：controlMode（2026-12-08）────────────────────────────────
 * 事故：canvas/ppt 的桥入口被模板写成 controlMode:'canvas'/'ppt'，适配器又按 impl.controlMode
 * 装配描述符面，54 条能力描述符在宿主上被注册表拒收，只 warn。准入闸必须把「没写」「写错」都拦下。 */
const ENTRY = (controlModeLine) => `
import { createPlugin, workbench } from '@capyclaw/foundation/abi'
export default createPlugin({
  name: 'demo-workbench', version: '1.0.0', requires: ['os.workbench@^1'],
  implements: [workbench({
    id: 'demo', mountPath: '/capyclaw/demo', domain: 'demo', title: '演示', suite: 'demo',${controlModeLine}
    setup: () => ({ registry: { TOOLS: [], TOOL_IMPL: {} } }),
  })],
}, import.meta.url)
`
const CONTEXT = { appId: 'demo', declaredMountPaths: ['/capyclaw/demo'] }

test('R9：controlMode 合法值通过，缺失与词表外的值都报', () => {
  assert.deepEqual(workbenchLiteralIssues(ENTRY(` controlMode: 'interface',`), CONTEXT), [])
  assert.deepEqual(workbenchLiteralIssues(ENTRY(` controlMode: 'browser',`), CONTEXT), [])

  const missing = workbenchLiteralIssues(ENTRY(''), CONTEXT)
  assert.equal(missing.length, 1)
  assert.ok(missing[0].includes("必须显式声明 controlMode: 'interface' 或 'browser'"), missing[0])
  assert.ok(missing[0].includes('实际：未写'), missing[0])

  const illegal = workbenchLiteralIssues(ENTRY(` controlMode: 'canvas',`), CONTEXT)
  assert.equal(illegal.length, 1)
  assert.ok(illegal[0].includes("controlMode 非法：'canvas'"), illegal[0])
  assert.ok(illegal[0].includes('只能是 interface | browser'), illegal[0])
})

test('R9：domain / mountPath 的旧检查不变，且与 controlMode 一起报', () => {
  const both = workbenchLiteralIssues(ENTRY(` controlMode: 'ppt',`).replace("domain: 'demo'", "domain: 'ppt'"), CONTEXT)
  assert.equal(both.length, 2)
  assert.ok(both[0].includes('domain 必须是字面量且等于 app id'), both[0])
  assert.ok(both[1].includes("controlMode 非法：'ppt'"), both[1])

  const moved = workbenchLiteralIssues(ENTRY(` controlMode: 'interface',`).replace("/capyclaw/demo'", "/capyclaw/other'"), {
    appId: 'demo', declaredMountPaths: ['/capyclaw/demo'],
  })
  assert.equal(moved.length, 1)
  assert.ok(moved[0].includes('mountPath 必须是字面量'), moved[0])
})

test('R9：surfaceLiterals 读出 controlMode 字面量（单双引号都认）', () => {
  assert.equal(surfaceLiterals(ENTRY(` controlMode: 'browser',`)).controlMode, 'browser')
  assert.equal(surfaceLiterals(ENTRY(` controlMode: "interface",`)).controlMode, 'interface')
  assert.equal(surfaceLiterals(ENTRY('')).controlMode, null)
  assert.equal(surfaceLiterals('export default 1'), null)
})