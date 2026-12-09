/**
 * 组合锁契约测试：写锁方（tooling/build/lib/app-assemble.mjs）与校验方
 * （layers/l2-libraries/capyclaw-suite-kit/src/profile.mjs 的 installSuites）必须对同一份
 * 内容算出同一个 sha256，且 strict 模式下内容不符要拒绝启用。
 *
 * 为什么需要一个测试而不是只靠 check:locks：check:locks 只证明「产物里的锁与产物一致」，
 * 不证明「安装侧会拒装被改过的包」。这里两边都钉：
 *   1. 锁里的 path 指包内文件、sha256 与独立复算一致；
 *   2. 干净副本 + strict → 放行；
 *   3. 篡改成员 manifest 但版本号不变 + strict → 抛错（版本号一致 ≠ 内容一致）；
 *   4. 同一份篡改 + strict:false → 只告警，suiteLocks.ok=false 且列进 mismatched；
 *   5. CRLF 检出：成员 manifest 用 CRLF 写盘时哈希不变（行尾归一必须两边一致）。
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const asUrl = (file) => new URL(`file://${file.replace(/\\/g, '/')}`).href
const { assembleSuiteDir } = await import(asUrl(path.join(ROOT, 'tooling/build/lib/app-assemble.mjs')))
const { installSuites } = await import(asUrl(path.join(ROOT, 'layers/l2-libraries/capyclaw-suite-kit/src/profile.mjs')))

const MEMBER = 'fixture-member'
const eolNormalized = (text) => text.replaceAll('\r\n', '\n')
const hashOf = (dir) => {
  const pkgText = fs.readFileSync(path.join(dir, 'package.json'), 'utf8')
  const suiteFile = path.join(dir, 'dsh-suite.json')
  const extra = fs.existsSync(suiteFile) ? fs.readFileSync(suiteFile, 'utf8') : ''
  return crypto.createHash('sha256').update(eolNormalized(pkgText) + eolNormalized(extra)).digest('hex')
}

/** 造夹具：套件 + 一个 path 成员 + 能装进 profile 的最小清单。 */
function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'composition-lock-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const suiteDir = path.join(root, 'suite')
  fs.mkdirSync(path.join(suiteDir, 'member'), { recursive: true })
  fs.writeFileSync(path.join(suiteDir, 'cordis.patch.yml'), '[]\n')
  fs.writeFileSync(path.join(suiteDir, 'package.json'), JSON.stringify({
    name: 'fixture-suite',
    version: '0.1.0',
    type: 'module',
    dsh: { bundle: { patch: './cordis.patch.yml' }, suite: './dsh-suite.json' },
  }, null, 2) + '\n')
  fs.writeFileSync(path.join(suiteDir, 'dsh-suite.json'), JSON.stringify({
    name: 'fixture-suite',
    version: '0.1.0',
    packages: { [MEMBER]: { role: 'runtime', version: '^1.0.0', path: './member' } },
    rows: [{ id: 'member', name: MEMBER }],
  }, null, 2) + '\n')
  fs.writeFileSync(path.join(suiteDir, 'member', 'package.json'), JSON.stringify({
    name: MEMBER, version: '1.0.0', main: 'index.js',
  }, null, 2) + '\n')
  fs.writeFileSync(path.join(suiteDir, 'member', 'index.js'), 'export const member = true\n')

  const { outDir } = assembleSuiteDir({
    suiteDir, projectRoot: root, id: 'fixture', kind: 'direct', out: root, quiet: true,
  })

  const profileDir = path.join(root, 'profiles', 'fixture')
  fs.mkdirSync(profileDir, { recursive: true })
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'fixture-profile', version: '1.0.0', private: true,
    dependencies: {}, dsh: { profile: { bundles: [] } },
  }, null, 2) + '\n')

  return { root, outDir, suite: path.join(outDir), dshHome: root, profile: 'fixture' }
}

const install = (fixture, extra = {}) => installSuites({
  suiteInputs: [fixture.suite],
  profile: fixture.profile,
  dshHome: fixture.dshHome,
  dryRun: true,
  ...extra,
})

test('锁里的 path 指向包内文件，sha256 与独立复算一致', (t) => {
  const fixture = makeFixture(t)
  const lockPath = path.join(fixture.outDir, 'composition.lock.json')
  assert.ok(fs.existsSync(lockPath), '拼装产物必须带 composition.lock.json')
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))

  const manifest = JSON.parse(fs.readFileSync(path.join(fixture.outDir, 'dsh-suite.json'), 'utf8'))
  assert.equal(lock.suite, manifest.name, '锁的 suite 必须是 dsh-suite.json 的 name（安装侧拿它比）')

  for (const [name, locked] of Object.entries(lock.packages)) {
    const dir = path.resolve(fixture.outDir, locked.path)
    assert.ok(dir.startsWith(fixture.outDir + path.sep), `${name} 的 path 必须落在包内`)
    assert.equal(hashOf(dir), locked.sha256, `${name} 的 sha256 必须与复算一致`)
  }
})

test('干净产物 + strict → 放行，且 suiteLocks.ok=true', (t) => {
  const fixture = makeFixture(t)
  const plan = install(fixture, { strict: true })
  assert.equal(plan.suiteLocks.length, 1)
  assert.equal(plan.suiteLocks[0].ok, true)
  assert.deepEqual(plan.suiteLocks[0].mismatched, [])
})

test('篡改成员 manifest（版本号不变）+ strict → 拒绝启用', (t) => {
  const fixture = makeFixture(t)
  const memberPkgPath = path.join(fixture.outDir, 'node_modules', MEMBER, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(memberPkgPath, 'utf8'))
  pkg.description = 'tampered'
  fs.writeFileSync(memberPkgPath, JSON.stringify(pkg, null, 2) + '\n')

  assert.throws(() => install(fixture, { strict: true }), /内容与锁不一致/)
})

test('同一份篡改 + strict:false → 只告警，ok=false 且列进 mismatched', (t) => {
  const fixture = makeFixture(t)
  const memberPkgPath = path.join(fixture.outDir, 'node_modules', MEMBER, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(memberPkgPath, 'utf8'))
  pkg.description = 'tampered'
  fs.writeFileSync(memberPkgPath, JSON.stringify(pkg, null, 2) + '\n')

  const plan = install(fixture, { strict: false })
  assert.equal(plan.suiteLocks[0].ok, false)
  assert.ok(plan.suiteLocks[0].mismatched.includes(MEMBER))
  assert.ok(plan.warnings.some((warning) => /内容与锁不一致/.test(warning)))
})

test('成员 manifest 用 CRLF 写盘时哈希不变（两边行尾归一一致）', (t) => {
  const fixture = makeFixture(t)
  const memberPkgPath = path.join(fixture.outDir, 'node_modules', MEMBER, 'package.json')
  const text = fs.readFileSync(memberPkgPath, 'utf8').replaceAll('\n', '\r\n')
  fs.writeFileSync(memberPkgPath, text)

  const plan = install(fixture, { strict: true })
  assert.equal(plan.suiteLocks[0].ok, true, 'CRLF 检出不应制造假漂移')
})