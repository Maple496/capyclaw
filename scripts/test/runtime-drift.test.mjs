/**
 * 运行态漂移闸的测试（scripts/checks/check-runtime-drift.mjs）。
 *
 * 守三件事：
 *   1. 加载面认得准——`test/ bench/ docs/` 与非代码扩展不参与指纹，
 *      否则「改个测试就红」会让这条闸三天内被所有人无视；
 *   2. 漂移认得全——改内容 / 增文件 / 删文件 / 换链接目标 / bundle 增删，
 *      五种形态都要报出来，且报错里要能指名到文件；
 *   3. 录制有立场——加载面脏就拒绝录基线（这是它存在的理由），
 *      但只有 test 脏时要放行（不然开发机根本用不了）。
 *
 * 第 3 条是实际权衡：如果连 `*.test.mjs` 都拦，开发机每改一次测试就得
 * `--allow-dirty`，那这条闸就会退化成「总是黄灯」，等于没有。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { execFileSync } from 'node:child_process'

import {
  compareRuntime,
  hashDir,
  isLoadable,
  recordRuntime,
  scanRuntime,
  treeHash,
} from '../checks/check-runtime-drift.mjs'

/* ----------------------------- 夹具 ----------------------------- */

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function write(dir, rel, body) {
  const abs = path.join(dir, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, body)
  return abs
}

/** 一个最小的 git 仓库，返回其根。 */
function makeRepo(t) {
  const dir = tmp(t, 'drift-repo-')
  const g = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' })
  g('init', '-q')
  write(dir, 'pkg/package.json', JSON.stringify({ name: '@capyclaw/demo', version: '1.0.0' }))
  write(dir, 'pkg/index.js', 'export const a = 1\n')
  write(dir, 'pkg/client/panel.js', 'export const panel = 1\n')
  write(dir, 'pkg/test/unit.test.mjs', 'test\n')
  g('add', '-A')
  g('commit', '-qm', 'init')
  return { dir, g }
}

/** 造一个 profile：bundle 清单 + 指回真实目录的 junction。 */
function makeProfile(t, links) {
  const dir = tmp(t, 'drift-profile-')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: Object.keys(links) } } }))
  for (const [name, real] of Object.entries(links)) {
    const at = path.join(dir, 'node_modules', name)
    fs.mkdirSync(path.dirname(at), { recursive: true })
    fs.symlinkSync(real, at, 'junction')
  }
  return dir
}

/* ----------------------------- 加载面 ----------------------------- */

test('isLoadable：运行时文件算，测试/基准/文档不算', () => {
  for (const rel of ['index.js', 'package.json', 'client/panel.js', 'dsh-suite.json', 'cordis.patch.yml', 'ui/style.css', 'icon.svg']) {
    assert.equal(isLoadable(rel), true, `${rel} 应该算加载面`)
  }
  for (const rel of ['test/unit.test.mjs', 'test/a/b.mjs', 'bench/metrics.json', 'docs/x.html', 'README.md', 'NOTES.txt', 'bench/run.cpuprofile', '.hidden.js']) {
    assert.equal(isLoadable(rel), false, `${rel} 不该算加载面`)
  }
})

test('hashDir：跳过 node_modules 与测试目录，只留加载面', (t) => {
  const dir = tmp(t, 'drift-hash-')
  write(dir, 'index.js', 'a')
  write(dir, 'package.json', '{}')
  write(dir, 'client/panel.js', 'b')
  write(dir, 'test/unit.test.mjs', 'c')
  write(dir, 'bench/report.json', '{}')
  write(dir, 'README.md', '# x')
  write(dir, 'node_modules/dep/index.js', 'd')

  const files = hashDir(dir)
  assert.deepEqual(Object.keys(files).sort(), ['client/panel.js', 'index.js', 'package.json'])
})

test('treeHash：与文件顺序无关，内容变则变', () => {
  const a = { 'x.js': '1', 'y.js': '2' }
  const b = { 'y.js': '2', 'x.js': '1' }
  assert.equal(treeHash(a), treeHash(b))
  assert.notEqual(treeHash(a), treeHash({ 'x.js': '1', 'y.js': '3' }))
})

test('hashDir：装配时间戳变了不算漂移，内容变了才算', (t) => {
  const dir = tmp(t, 'drift-volatile-')
  write(dir, 'assemble.json', JSON.stringify({ suite: 'x', sourceHash: 'abc', assembledAt: '2026-01-01T00:00:00.000Z' }))
  const before = hashDir(dir)

  /* 只是重建了一次：时间戳变、其余原样 */
  write(dir, 'assemble.json', JSON.stringify({ suite: 'x', sourceHash: 'abc', assembledAt: '2026-02-02T00:00:00.000Z' }))
  assert.deepEqual(hashDir(dir), before, '只有 assembledAt 变化时不该报漂移')

  /* 真的换了内容 */
  write(dir, 'assemble.json', JSON.stringify({ suite: 'x', sourceHash: 'DIFFERENT', assembledAt: '2026-02-02T00:00:00.000Z' }))
  assert.notDeepEqual(hashDir(dir), before, 'sourceHash 变了必须能看出来')
})

test('hashDir：非 JSON 仍按字节算，不做任何归一', (t) => {
  const dir = tmp(t, 'drift-raw-')
  write(dir, 'index.js', 'assembledAt: 1')
  const a = hashDir(dir)
  write(dir, 'index.js', 'assembledAt: 2')
  assert.notDeepEqual(hashDir(dir), a)
})

/* ----------------------------- 比对 ----------------------------- */

/** 造一对「锁 + 当前」的最小对象，只关心 entries。 */
function pair(overrides = {}) {
  const files = { 'index.js': 'h1', 'client/panel.js': 'h2' }
  const base = {
    version: 1,
    profile: 'C:/p',
    bundles: ['@capyclaw/demo'],
    patchHash: 'p1',
    entries: [{
      name: '@capyclaw/demo',
      mode: 'link',
      real: 'C:/repo/pkg',
      version: '1.0.0',
      gitHead: 'abc',
      fileCount: 2,
      tree: treeHash(files),
      files,
    }],
  }
  const lock = { ...base, recordedAt: '2026-11-30T00:00:00.000Z', recordedDirty: [] }
  const current = { ...base, ...overrides }
  return { lock, current }
}

const codesOf = (findings) => findings.map((f) => f.code)

test('compareRuntime：一致时没有任何发现项', () => {
  const { lock, current } = pair()
  assert.deepEqual(compareRuntime(lock, current), [])
})

test('compareRuntime：文件内容变了要指名到文件', () => {
  const { lock, current } = pair()
  const files = { ...current.entries[0].files, 'client/panel.js': 'CHANGED' }
  current.entries = [{ ...current.entries[0], files, tree: treeHash(files) }]

  const findings = compareRuntime(lock, current)
  assert.deepEqual(codesOf(findings), ['FILES_CHANGED'])
  assert.equal(findings[0].level, 'error')
  assert.match(findings[0].message, /client\/panel\.js/)
})

test('compareRuntime：新增与删除文件各报一次', () => {
  const { lock, current } = pair()
  const files = { 'index.js': 'h1', 'client/new.js': 'h3' }
  current.entries = [{ ...current.entries[0], files, tree: treeHash(files) }]

  const findings = compareRuntime(lock, current)
  assert.deepEqual(codesOf(findings).sort(), ['FILES_ADDED', 'FILES_REMOVED'])
})

test('compareRuntime：bundle 增删都是 error（能力静默变化）', () => {
  const { lock, current } = pair({ bundles: ['@capyclaw/demo', '@capyclaw/extra'] })
  assert.deepEqual(codesOf(compareRuntime(lock, current)), ['BUNDLE_ADDED'])

  const removed = pair({ bundles: [] })
  assert.deepEqual(codesOf(compareRuntime(removed.lock, removed.current)), ['BUNDLE_REMOVED'])
})

test('compareRuntime：bundle 只是换顺序，只出提示不报错', () => {
  const { lock, current } = pair({ bundles: ['@capyclaw/demo'] })
  // 顺序变化需要两个 bundle 才看得出来
  const files = { 'index.js': 'h1' }
  const two = (order) => ({
    version: 1, profile: 'C:/p', bundles: order, patchHash: 'p1',
    entries: order.map((name) => ({
      name, mode: 'link', real: `C:/repo/${name}`, version: '1.0.0', gitHead: 'abc',
      fileCount: 1, tree: treeHash(files), files,
    })),
  })
  const l = { ...two(['a', 'b']), recordedAt: 'x', recordedDirty: [] }
  const c = two(['b', 'a'])
  const findings = compareRuntime(l, c)
  assert.deepEqual(codesOf(findings), ['BUNDLE_ORDER'])
  assert.equal(findings[0].level, 'warn')
  void lock
  void current
})

test('compareRuntime：链接目标换了等于换了实现来源', () => {
  const { lock, current } = pair()
  current.entries = [{ ...current.entries[0], real: 'C:/other/pkg', tree: 'nope', files: null }]

  const findings = compareRuntime(lock, current)
  assert.deepEqual(codesOf(findings), ['TARGET_MOVED'])
})

test('compareRuntime：基线自己就脏，每次都要提醒', () => {
  const { lock, current } = pair()
  lock.recordedDirty = ['@capyclaw/demo  M pkg/index.js']

  const findings = compareRuntime(lock, current)
  assert.deepEqual(codesOf(findings), ['BASELINE_DIRTY'])
  assert.equal(findings[0].level, 'warn')
})

/* ----------------------------- 录制 ----------------------------- */

test('recordRuntime：加载面脏就拒绝，并指名到文件', (t) => {
  const { dir } = makeRepo(t)
  const profile = makeProfile(t, { '@capyclaw/demo': path.join(dir, 'pkg') })

  fs.writeFileSync(path.join(dir, 'pkg/index.js'), 'export const a = 2\n')

  assert.throws(
    () => recordRuntime(profile),
    (err) => {
      assert.ok(Array.isArray(err.dirty))
      assert.ok(err.dirty.some((d) => /index\.js/.test(d.line)), '拒绝理由里要出现具体文件')
      return true
    },
  )
})

test('recordRuntime：只有测试文件脏时放行（否则开发机没法用）', (t) => {
  const { dir } = makeRepo(t)
  const profile = makeProfile(t, { '@capyclaw/demo': path.join(dir, 'pkg') })

  fs.writeFileSync(path.join(dir, 'pkg/test/unit.test.mjs'), 'changed\n')

  const lock = recordRuntime(profile)
  assert.equal(lock.bundles.length, 1)
  assert.deepEqual(lock.recordedDirty, [])
  assert.ok(lock.entries[0].fileCount >= 2)
})

test('recordRuntime → scanRuntime 往返一致', (t) => {
  const { dir } = makeRepo(t)
  const profile = makeProfile(t, { '@capyclaw/demo': path.join(dir, 'pkg') })

  const lock = recordRuntime(profile)
  const current = scanRuntime(profile)
  assert.deepEqual(compareRuntime(lock, current), [])

  /* 真改一个加载面文件，必须被抓到 */
  fs.writeFileSync(path.join(dir, 'pkg/client/panel.js'), 'export const panel = 999\n')
  const after = compareRuntime(lock, scanRuntime(profile))
  assert.deepEqual(codesOf(after), ['FILES_CHANGED'])
  assert.match(after[0].message, /client\/panel\.js/)
})

test('scanRuntime：不存在的 bundle 标 unresolved，不当成漂移', (t) => {
  const { dir } = makeRepo(t)
  const profile = makeProfile(t, { '@capyclaw/demo': path.join(dir, 'pkg') })
  const pkg = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'))
  pkg.dsh.profile.bundles.push('@deepseek-ai/dsh-base')
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify(pkg))

  const snap = scanRuntime(profile)
  const builtin = snap.entries.find((e) => e.name === '@deepseek-ai/dsh-base')
  assert.equal(builtin.mode, 'unresolved')

  const lock = { ...snap, recordedAt: 'x', recordedDirty: [] }
  assert.deepEqual(compareRuntime(lock, scanRuntime(profile)), [])
})