/** 安装状态以 profile 为唯一事实：状态机（无 pending-restart 推导）、record 不参与判定、实时读盘、短名 bundle 匹配、
 *  unknown、依赖者扫描、受保护。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  classifyInstall, createInstallState, readProfileContext, bundleMatches, scanDependents,
  storeSelfReason, packagePresent, readInstalledVersion, packageCandidates, STORE_SELF_PACKAGE,
  INSTALL_STATES, INSTALLED_STATES, DERIVABLE_INSTALL_STATES,
} from '../lib/install-state.mjs'
import { makeProfile, quiet } from './helpers.mjs'

const APP = { id: 'sculta', package: '@capyclaw/sculta-suite', install: { backend: 'capyclaw-url', package: '@capyclaw/sculta-suite' } }
const futureRecord = { package: '@capyclaw/sculta-suite', backend: 'capyclaw-url', installedAt: '2099-01-01T00:00:00.000Z' }
const pastRecord = { package: '@capyclaw/sculta-suite', backend: 'capyclaw-url', installedAt: '2020-01-01T00:00:00.000Z' }

test('状态机：not-installed → disabled → enabled → broken → enabled（profile 事实，不看商店记录/时间）', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  let ctx = await readProfileContext(p.profileDir)
  assert.equal(ctx.ok, true)
  assert.equal(classifyInstall(APP, ctx), 'not-installed')

  /* 包在 node_modules 但不在启用列表 → disabled */
  p.putPkg('@capyclaw/sculta-suite')
  ctx = await readProfileContext(p.profileDir)
  assert.equal(classifyInstall(APP, ctx), 'disabled')

  /* 依赖声明里有它（node_modules 没有）也算存在 → disabled */
  const p2 = makeProfile({ dependencies: { '@capyclaw/sculta-suite': 'link:x' } }); t.after(p2.clean)
  assert.equal(classifyInstall(APP, await readProfileContext(p2.profileDir)), 'disabled')

  /* 启用列表里（短名）且包存在 → enabled */
  p.addBundle('sculta-suite')
  ctx = await readProfileContext(p.profileDir)
  assert.equal(classifyInstall(APP, ctx), 'enabled')

  /* 启用列表里有它但包不存在 → broken */
  p.removePkg('@capyclaw/sculta-suite')
  ctx = await readProfileContext(p.profileDir)
  assert.equal(classifyInstall(APP, ctx), 'broken')
  /* 短名装在 node_modules/sculta-suite 也算存在 */
  p.putPkg('sculta-suite')
  assert.equal(classifyInstall(APP, ctx), 'enabled')
})

test('判定不读商店记录：同一 profile 下，有无 record、installedAt 早晚、backend/simulated 都不改变结果；pending-restart 永不产出', async (t) => {
  const p = makeProfile({ bundles: ['sculta-suite'] }); t.after(p.clean)
  p.putPkg('sculta-suite')
  const ctx = await readProfileContext(p.profileDir)
  const st = createInstallState({ profileDir: p.profileDir, log: quiet })
  assert.equal(classifyInstall(APP, ctx), 'enabled')
  const records = [null, pastRecord, futureRecord, { installedAt: '2099-12-31T23:59:59.999Z', simulated: true }, { backend: 'local-demo' }, { fake: true }]
  for (const record of records) {
    /* 旧签名 classifyInstall(app, record, ctx, {startedAt}) 的额外参数一律被忽略 */
    assert.equal(classifyInstall(APP, ctx, record, { startedAt: new Date(0) }), 'enabled')
    assert.equal(classifyInstall(APP, ctx, record, { startedAt: new Date('2098-01-01T00:00:00Z') }), 'enabled')
    /* 新签名 view(app)：不传记录；即便传了也被忽略 */
    assert.deepEqual(await st.view(APP), { installState: 'enabled', installed: true })
    assert.deepEqual(await st.view(APP, record), { installState: 'enabled', installed: true })
  }
  assert.ok(!DERIVABLE_INSTALL_STATES.includes('pending-restart'), 'pending-restart 不再可推导')
  /* 词汇表六态保留；installed 集合对可产出的五态恰为 enabled/disabled/broken 三者 */
  assert.deepEqual([...INSTALL_STATES].sort(), ['broken', 'disabled', 'enabled', 'not-installed', 'pending-restart', 'unknown'])
  assert.deepEqual(DERIVABLE_INSTALL_STATES.filter((s) => INSTALLED_STATES.has(s)).sort(), ['broken', 'disabled', 'enabled'])
  /* packageCandidates 只吃目录元数据，不因 record 多出候选 */
  assert.deepEqual(packageCandidates(APP, { package: '@capyclaw/other' }), ['@capyclaw/sculta-suite'])
  assert.deepEqual(packageCandidates({ id: 'x' }), [])
})

test('实时读盘（无缓存）：profile 变了下一次 view 立刻变（装→启用→停用→移除包→卸载）', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const st = createInstallState({ profileDir: p.profileDir, log: quiet })
  const ppt = { id: 'ppt', package: '@capyclaw/ppt-suite' }
  assert.deepEqual(await st.view(ppt), { installState: 'not-installed', installed: false })
  p.putPkg('@capyclaw/ppt-suite'); p.addBundle('@capyclaw/ppt-suite')
  assert.deepEqual(await st.view(ppt), { installState: 'enabled', installed: true })
  p.setBundles(['@deepseek-ai/dsh-base'])
  assert.deepEqual(await st.view(ppt), { installState: 'disabled', installed: true })
  p.removePkg('@capyclaw/ppt-suite')
  assert.deepEqual(await st.view(ppt), { installState: 'not-installed', installed: false })
})

test('状态机：读不到 profile → unknown、installed:false，不报错', async () => {
  assert.equal(classifyInstall(APP, { ok: false }), 'unknown')
  const missing = await readProfileContext(path.join(path.sep, 'definitely', 'not', 'here'))
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'PROFILE_UNREADABLE')
  assert.equal(classifyInstall(APP, missing), 'unknown')
  assert.equal(classifyInstall(APP, await readProfileContext(null)), 'unknown')
  const st = createInstallState({ profileDir: null, log: quiet })
  assert.deepEqual(await st.view(APP), { installState: 'unknown', installed: false })
  assert.deepEqual(await st.view(APP, futureRecord), { installState: 'unknown', installed: false })
})

test('createInstallState.view：installed 仅见 enabled/disabled/broken 为 true（pending-restart 不再产出）；坏 profile JSON → unknown', async (t) => {
  const p = makeProfile({ bundles: ['sculta-suite', '@capyclaw/app-store-suite'] }); t.after(p.clean)
  p.putPkg('sculta-suite')
  p.putPkg(STORE_SELF_PACKAGE)
  const st = createInstallState({ profileDir: p.profileDir, log: quiet })
  assert.deepEqual(await st.view(APP), { installState: 'enabled', installed: true })
  const ppt = { id: 'ppt', package: '@capyclaw/ppt-suite' }
  assert.deepEqual(await st.view(ppt), { installState: 'not-installed', installed: false })
  const self = await st.view({ id: 'app-store', package: STORE_SELF_PACKAGE })
  assert.deepEqual(self, { installState: 'enabled', installed: true })
  /* 坏 JSON 的 profile → unknown 而不是抛错 */
  const bad = makeProfile(); t.after(bad.clean)
  writeFileSync(path.join(bad.profileDir, 'package.json'), '{not json', 'utf8')
  assert.deepEqual(await createInstallState({ profileDir: bad.profileDir, log: quiet }).view(ppt), { installState: 'unknown', installed: false })
})

test('匹配规则：bundle === pkg，或 pkg 以 /bundle 结尾，或 bundle === install.suite；工具函数', async (t) => {
  assert.equal(bundleMatches('sculta-suite', ['@capyclaw/sculta-suite']), true)
  assert.equal(bundleMatches('@capyclaw/sculta-suite', ['@capyclaw/sculta-suite']), true)
  assert.equal(bundleMatches('sculta', ['@capyclaw/sculta-suite']), false)
  assert.equal(bundleMatches('my-suite', ['@capyclaw/sculta-suite'], 'my-suite'), true, 'bundle === install.suite')
  assert.equal(bundleMatches('', ['x']), false)
  const p = makeProfile({ dependencies: { 'dsh-mobile-plugin': '1.0.0' } }); t.after(p.clean)
  p.putPkg('@capyclaw/sculta-suite', { version: '0.1.0' })
  const ctx = await readProfileContext(p.profileDir)
  assert.equal(packagePresent(ctx, 'dsh-mobile-plugin'), true, 'dependencies 里有它')
  assert.equal(packagePresent(ctx, '@capyclaw/sculta-suite'), true, 'node_modules 里有它')
  assert.equal(packagePresent(ctx, '@capyclaw/nope'), false)
  assert.equal(readInstalledVersion(p.profileDir, '@capyclaw/sculta-suite'), '0.1.0')
  assert.equal(readInstalledVersion(p.profileDir, '@capyclaw/nope'), null)
  assert.equal(storeSelfReason(STORE_SELF_PACKAGE), 'STORE_SELF')
  assert.equal(storeSelfReason('@capyclaw/ppt-suite'), null)
})

test('依赖者扫描：dependencies / peerDependencies / dsh.requires / dsh-suite.json 引用目标包 → 记为依赖者；目标自身与无关节点不算', async (t) => {
  const p = makeProfile({ bundles: ['@capyclaw/core', '@capyclaw/sculta-suite', '@capyclaw/dep-a', 'dep-b', '@capyclaw/requires-c', '@capyclaw/suite-d', '@capyclaw/clean'] })
  t.after(p.clean)
  p.putPkg('@capyclaw/core')
  p.putPkg('@capyclaw/sculta-suite')
  p.putPkg('@capyclaw/dep-a', { dependencies: { '@capyclaw/sculta-suite': '^0.1.0' } })
  p.putPkg('dep-b', { peerDependencies: { '@capyclaw/sculta-suite': '*' } })
  p.putPkg('@capyclaw/requires-c', { dsh: { requires: { '@capyclaw/sculta-suite': '^0.1.0' } } })
  /* 短名 bundle 装在 scoped 路径下也要能定位 */
  p.putPkg('@capyclaw/suite-d', { suite: { base: ['@capyclaw/core'], packages: { '@capyclaw/suite-d-workbench': { role: 'runtime', requires: { '@capyclaw/sculta-suite': '^0.1.0' } } } } })
  p.putPkg('@capyclaw/clean', { dependencies: { '@capyclaw/core': '^0.1.0' } })
  const ctx = await readProfileContext(p.profileDir)
  const found = await scanDependents(ctx, { package: '@capyclaw/sculta-suite', excludeBundles: ['sculta-suite'] })
  const by = Object.fromEntries(found.map((d) => [d.bundle, d]))
  assert.deepEqual(Object.keys(by).sort(), ['@capyclaw/dep-a', '@capyclaw/requires-c', '@capyclaw/suite-d', 'dep-b'])
  assert.deepEqual(by['@capyclaw/dep-a'].via, ['dependencies'])
  assert.deepEqual(by['dep-b'].via, ['dependencies'], 'peerDependencies 也算')
  assert.deepEqual(by['@capyclaw/requires-c'].via, ['dsh.requires'])
  assert.deepEqual(by['@capyclaw/suite-d'].via, ['dsh-suite.json'])
  assert.equal(by['@capyclaw/suite-d'].package, '@capyclaw/suite-d')
  /* dsh.requires 数组形式；目标自身（按 install.suite 短名）不算依赖者 */
  p.putPkg('@capyclaw/req-arr', { dsh: { requires: ['@capyclaw/sculta-suite'] } })
  p.addBundle('@capyclaw/req-arr')
  const again = await scanDependents(await readProfileContext(p.profileDir), { package: '@capyclaw/sculta-suite', excludeBundles: ['sculta-suite'] })
  assert.deepEqual(again.map((d) => [d.bundle, d.via]).sort(), [['@capyclaw/dep-a', ['dependencies']], ['@capyclaw/req-arr', ['dsh.requires']], ['@capyclaw/requires-c', ['dsh.requires']], ['@capyclaw/suite-d', ['dsh-suite.json']], ['dep-b', ['dependencies']]])
  /* 读不到 profile / 缺目标 → []，不抛错 */
  assert.deepEqual(await scanDependents({ ok: false }, { package: 'x' }), [])
  assert.deepEqual(await scanDependents(ctx, { package: null }), [])
})
