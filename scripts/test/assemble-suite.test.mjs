/**
 * 套件拼装（tooling/build/lib/app-assemble.mjs —— 全仓唯一实现）的契约测试。
 *
 * 背景事故：capyclaw 套件把 `@capyclaw/capyclaw-file-center` 写进了 dsh-suite.json
 * 的 path 成员，却漏写在套件 package.json 的 dependencies 里。于是拼装产物里明明有
 * node_modules/@capyclaw/capyclaw-file-center，npm pack/publish 仍会把它剥掉
 * （npm 只保留「bundledDependencies 里 且 在依赖图可达」的包）——发出去的 tarball
 * 缺文件中心，而 check:assemble 只看源码指纹，依旧显示 fresh。
 *
 * 这里钉死五件事：
 *   1. path 成员会被自动补进 staging 清单的 dependencies（版本取成员自身 package.json）；
 *   2. 每个成员都必须真的在包内、且在 bundledDependencies 里（否则拼装直接失败）；
 *   3. --check 除了新鲜度，还要跑自包含闸：产物不自包含时报 invalid，而不是 fresh；
 *   4. 清单路径越出 app 目录（把实现路径焊进产品）→ 拼装直接失败；
 *   5. 重复拼装不得删除/重建产物目录本身（DSH 会报 package-moved）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const MODULE = path.join(ROOT, 'tooling/build/lib/app-assemble.mjs')

const { assembleSuiteDir, checkSuiteDir } = await import(new URL(`file://${MODULE.replace(/\\/g, '/')}`).href)

const MEMBER = '@fixture/member'
const MEMBER2 = '@fixture/member-two'

/**
 * 造一个最小套件：清单 + 两个 path 成员 + 一个插件入口文件。
 *
 * projectRoot（= 夹具根）就是「app 目录」：成员必须在它里面，否则按越界处理。
 */
function makeSuite(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assemble-suite-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const suiteDir = path.join(dir, 'suite')
  fs.mkdirSync(path.join(suiteDir, 'member'), { recursive: true })
  fs.mkdirSync(path.join(suiteDir, 'member-two'), { recursive: true })
  fs.writeFileSync(path.join(suiteDir, 'plugin.mjs'), 'export const plugin = true\n')
  /* 关键点：dependencies 故意不写成员，模拟「人忘了同步两处」。 */
  fs.writeFileSync(
    path.join(suiteDir, 'package.json'),
    JSON.stringify({
      name: '@fixture/suite',
      version: '0.1.0',
      type: 'module',
      dsh: {
        bundle: { patch: './cordis.patch.yml' },
        suite: './dsh-suite.json',
      },
    }, null, 2) + '\n',
  )
  /* 安装侧硬闸要求外壳声明 dsh.bundle.patch 且目标文件存在；内容最小即可。 */
  fs.writeFileSync(path.join(suiteDir, 'cordis.patch.yml'), '[]\n')
  fs.writeFileSync(
    path.join(suiteDir, 'dsh-suite.json'),
    JSON.stringify({
      name: '@fixture/suite',
      version: '0.1.0',
      packages: {
        [MEMBER]: { role: 'runtime', version: '^1.2.3', path: './member' },
        [MEMBER2]: { role: 'runtime', version: '^0.4.0', path: './member-two' },
      },
      rows: [{ id: 'member', name: MEMBER }, { id: 'member-two', name: MEMBER2 }],
    }, null, 2) + '\n',
  )
  const writeMember = (dirName, name, version) => {
    fs.writeFileSync(
      path.join(suiteDir, dirName, 'package.json'),
      JSON.stringify({ name, version, main: 'index.js' }, null, 2) + '\n',
    )
    fs.writeFileSync(path.join(suiteDir, dirName, 'index.js'), 'export const member = true\n')
  }
  writeMember('member', MEMBER, '1.2.3')
  writeMember('member-two', MEMBER2, '0.4.0')
  return { root: dir, suiteDir, projectRoot: dir }
}

const assemble = (fixture, extra = {}) => assembleSuiteDir({
  suiteDir: fixture.suiteDir,
  projectRoot: fixture.projectRoot,
  id: 'fixture',
  kind: 'direct',
  out: fixture.root,
  quiet: true,
  ...extra,
})

test('path 成员自动补进 dependencies，并进入 bundledDependencies', (t) => {
  const fixture = makeSuite(t)
  const { outDir, members } = assemble(fixture)

  assert.deepEqual(members.slice().sort(), [MEMBER, MEMBER2].sort(), '成员应来自 dsh-suite.json 的 path 条目')
  const pkg = JSON.parse(fs.readFileSync(path.join(outDir, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies[MEMBER], '^1.2.3', '应把成员补进依赖（版本取成员自身 package.json）')
  assert.equal(pkg.dependencies[MEMBER2], '^0.4.0')
  assert.ok(pkg.bundledDependencies.includes(MEMBER), '成员必须进 bundledDependencies，否则 tarball 会被剥掉')
  assert.ok(pkg.bundledDependencies.includes(MEMBER2))
  assert.ok(fs.existsSync(path.join(outDir, 'node_modules', MEMBER, 'index.js')), '成员实体要随包带上')
})

test('拼装后清单路径统一指向包内 node_modules', (t) => {
  const fixture = makeSuite(t)
  const { outDir } = assemble(fixture)
  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'dsh-suite.json'), 'utf8'))
  for (const name of Object.keys(manifest.packages)) {
    assert.equal(manifest.packages[name].path, `./node_modules/${name}`, '清单路径必须落在包内')
  }
})

test('新鲜且自包含 → fresh', (t) => {
  const fixture = makeSuite(t)
  assemble(fixture)
  const row = checkSuiteDir({ suiteDir: fixture.suiteDir, id: 'fixture', out: fixture.root })
  assert.equal(row.status, 'fresh')
  assert.deepEqual(row.errors, [])
})

test('产物不自包含 → invalid（而不是 fresh）', (t) => {
  const fixture = makeSuite(t)
  const { outDir } = assemble(fixture)
  const pkgFile = path.join(outDir, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
  pkg.bundledDependencies = pkg.bundledDependencies.filter((name) => name !== MEMBER)
  fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n')

  const row = checkSuiteDir({ suiteDir: fixture.suiteDir, id: 'fixture', out: fixture.root })
  assert.equal(row.status, 'invalid', '源码指纹没变，但包发出去会缺成员——必须是 invalid')
  assert.ok(
    row.errors.some((error) => error.includes(MEMBER)),
    `错误里要点名成员：${JSON.stringify(row.errors)}`,
  )
})

test('成员路径不可解析 → 拼装直接失败（不留半成品）', (t) => {
  const fixture = makeSuite(t)
  fs.rmSync(path.join(fixture.suiteDir, 'member'), { recursive: true, force: true })
  assert.throws(() => assemble(fixture), /路径不可解析/)
})

test('清单路径越出 app 目录 → 拼装直接失败（依赖倒置闸）', (t) => {
  const fixture = makeSuite(t)
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'))
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
  fs.writeFileSync(
    path.join(outside, 'package.json'),
    JSON.stringify({ name: '@fixture/outside', version: '1.0.0', main: 'index.js' }, null, 2) + '\n',
  )
  fs.writeFileSync(path.join(outside, 'index.js'), 'export default 1\n')

  const manifestFile = path.join(fixture.suiteDir, 'dsh-suite.json')
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  manifest.packages['@fixture/outside'] = { role: 'support', version: '^1.0.0', path: outside }
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n')

  assert.throws(() => assemble(fixture), /越界/, '把仓库外的实现路径写进清单必须被发现')
})

/* ------------------------------------------------------------------ *
 * 目录身份不变量
 *
 * 2026-11-27 事故：assemble 原来对产物目录 `rmSync` + `mkdirSync` 重建。DSH 0.2.2-rc.5
 * 的 profile 解析（dsh-app-boot/src/profile-resolution/resolver.ts:483-487）认的是包的
 * **真实目录**（realpath），目录一换身份就 `rejected.push('... requires a process
 * restart')`，于是之后每次 toggle bundle 都回 `restart-required / package-moved`——
 * 而且返回值里没有包名，用户只会看到一条无法定位的重启提示。
 *
 * 这条不变量很容易被「顺手改成先清空再重建」破坏，且破坏后**没有任何现有断言会红**
 * （指纹照样 fresh，产物照样自包含）。所以在这里显式钉住。
 * ------------------------------------------------------------------ */

test('重复拼装：产物目录本身不删除、不重建（否则下一次 toggle 报 package-moved）', (t) => {
  const fixture = makeSuite(t)
  const { outDir } = assemble(fixture)

  const removed = []
  const realRm = fs.rmSync
  fs.rmSync = function spy(target, options) {
    removed.push(path.resolve(String(target)))
    return realRm.call(this, target, options)
  }
  try {
    assemble(fixture)
  } finally {
    fs.rmSync = realRm
  }

  assert.ok(removed.length > 0, '前提：清空旧内容确实走了 rmSync（否则这条用例什么都没测到）')
  assert.equal(
    removed.some((target) => target === path.resolve(outDir)),
    false,
    `产物目录本身被删除了：${removed.filter((x) => x === path.resolve(outDir)).join(',')}——原地重写只许删子项`,
  )
})

test('重复拼装：旧文件整体清掉（原地重写不等于增量覆盖）', (t) => {
  const fixture = makeSuite(t)
  const { outDir } = assemble(fixture)

  const stale = path.join(outDir, 'stale-from-previous-build.js')
  const staleNested = path.join(outDir, 'node_modules', '@fixture', 'member-removed', 'index.js')
  fs.writeFileSync(stale, 'export default 1\n')
  fs.mkdirSync(path.dirname(staleNested), { recursive: true })
  fs.writeFileSync(staleNested, 'export default 2\n')

  assemble(fixture)

  assert.equal(fs.existsSync(stale), false, '上一版的顶层残留必须消失，否则产物混进过期文件')
  assert.equal(fs.existsSync(staleNested), false, 'node_modules 里的上一版成员同样要清掉')
  /* 反过来：新内容确实写进去了（不是「清空但没重写」这种假通过） */
  assert.ok(fs.existsSync(path.join(outDir, 'package.json')))
  assert.ok(fs.existsSync(path.join(outDir, 'node_modules', MEMBER, 'index.js')))
})

/* ---------------------------------------------------------------------------
 * CLI 契约：--check --app <id> 只报那一个 app
 *
 * 2026-11-30 修过一次真 bug：checkAll() 无条件遍历 APPS，`--check --app ppt`
 * 会把 8 个 app 全检查一遍（单 app 闸形同虚设），这里钉死。
 * --------------------------------------------------------------------------- */
test('CLI：--check --app <id> 只报指定的 app', () => {
  const cli = path.join(ROOT, 'tooling/build/assemble-app.mjs')
  const result = spawnSync(process.execPath, [cli, '--check', '--app', 'ppt'], { encoding: 'utf8' })
  const output = String(result.stdout || '') + String(result.stderr || '')
  const reported = output.split(/\r?\n/)
    .map((line) => /^[·✗]\s+([a-z][a-z0-9-]*):/.exec(line.trim()))
    .filter(Boolean)
    .map((match) => match[1])

  assert.deepEqual(reported, ['ppt'], `只应报告 ppt，实际报告了：${reported.join(', ') || '（无）'}\n${output}`)
})