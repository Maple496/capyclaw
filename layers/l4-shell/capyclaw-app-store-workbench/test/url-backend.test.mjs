/** 真实安装/卸载流程（capyclaw-url 后端 + store）：
 *  预检（NO_PACKAGE / HEAD / bytes 警告 / engines.dsh → INCOMPATIBLE_DSH）→ dsh plugin add → 校验（VERIFY_FAILED 不回滚）→ 记录；
 *  卸载：预览（依赖者 / 受保护）→ dsh plugin remove → 校验；缺端口/CLI 缺失/退出非 0/超时；store 路由；HTTP 面与状态码；浏览历史。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createUrlBackend, createRegistry, createLocalSource, preflightInstall, verifyInstalled, verifyRemoved, satisfiesRange, readRunningDshVersion, resolveTarball } from '../lib/sources.mjs'
import { createStore } from '../lib/store.mjs'
import { createStoreWorkbench, viewReportUrl, reportView, DEFAULT_CATALOG_URL } from '../lib/workbench.mjs'
import { createServiceHost } from '@capyclaw/service-host/src'
import { createToolHost } from '@capyclaw/tool-host/src'
import { makeProfile, makeDshCli, makeFetch, fakeSource, urlApp, quiet, readJson, TGZ, makePluginManager } from './helpers.mjs'

const app = (over = {}) => urlApp('fake', over)
const HEAD_OK = makeFetch()

test('semver：^ ~ >= <= > < = 精确、部分版本、||、预发布；无法解析 → null', () => {
  const s = (v, r) => satisfiesRange(v, r)
  assert.equal(s('0.2.5', '^0.2.3'), true)
  assert.equal(s('0.3.0', '^0.2.3'), false)
  assert.equal(s('1.5.0', '^0.2.3'), false)
  assert.equal(s('0.0.3', '^0.0.3'), true)
  assert.equal(s('0.0.4', '^0.0.3'), false)
  assert.equal(s('1.2.9', '~1.2.3'), true)
  assert.equal(s('1.3.0', '~1.2.3'), false)
  assert.equal(s('1.2.0', '>=1.2.0'), true)
  assert.equal(s('1.1.9', '>=1.2.0'), false)
  assert.equal(s('1.2.0', '<=1.2.0'), true)
  assert.equal(s('1.2.1', '>1.2.0'), true)
  assert.equal(s('1.2.0', '>1.2.0'), false)
  assert.equal(s('1.2.0', '<1.3.0'), true)
  assert.equal(s('1.3.0', '<1.3.0'), false)
  assert.equal(s('1.2.3', '=1.2.3'), true)
  assert.equal(s('1.2.3', '1.2.3'), true)
  assert.equal(s('1.9.0', '1'), true)
  assert.equal(s('2.0.0', '1'), false)
  assert.equal(s('1.2.9', '1.2'), true)
  assert.equal(s('1.3.0', '1.2'), false)
  assert.equal(s('2.1.0', '^1.0.0 || ^2.0.0'), true)
  assert.equal(s('3.0.0', '^1.0.0 || ^2.0.0'), false)
  assert.equal(s('1.2.3-beta.1', '^1.2.3-alpha'), true)
  assert.equal(s('1.2.3-beta.1', '^1.2.3'), false, '预发布版本不满足无预发布的 range')
  assert.equal(s('1.2.3', '>=1.0.0 <2.0.0'), true)
  assert.equal(s('2.0.0', '>=1.0.0 <2.0.0'), false)
  assert.equal(s('1.2.3', 'latest'), null)
  assert.equal(s('nope', '^1.0.0'), null)
  assert.equal(readRunningDshVersion() === null || /^\d+\.\d+\.\d+/.test(readRunningDshVersion()), true)
})

test('预检：NO_PACKAGE（local-demo / 缺 tarball）；HEAD 200；bytes 不一致只警告', async () => {
  await assert.rejects(() => preflightInstall({ id: 'ink', install: { backend: 'local-demo' } }, { fetchImpl: HEAD_OK }), (e) => e.code === 'NO_PACKAGE')
  await assert.rejects(() => preflightInstall({ id: 'x', package: 'p' }, { fetchImpl: HEAD_OK }), (e) => e.code === 'NO_PACKAGE')
  assert.equal(resolveTarball(app({ tarball: undefined, file: 'capyclaw-fake-1.0.0.tgz' }), 'https://capyclaw.com/packages/capyclaw/'), TGZ('fake', '1.0.0'))

  const fetchImpl = makeFetch({ head: { '*': { length: 1000 } } })
  const ok = await preflightInstall(app({ bytes: 1000 }), { fetchImpl, readDshVersion: () => null })
  assert.equal(ok.tarball, TGZ('fake', '1.0.0'))
  assert.deepEqual(ok.head, { status: 200, contentLength: 1000 })
  assert.deepEqual(ok.warnings, [])
  assert.equal(fetchImpl.calls[0].opts.method, 'HEAD')
  assert.ok(fetchImpl.calls[0].opts.signal, 'HEAD 带 AbortSignal')

  const mismatch = await preflightInstall(app({ bytes: 999 }), { fetchImpl, readDshVersion: () => null })
  assert.equal(mismatch.warnings.length, 1)
  assert.match(mismatch.warnings[0], /包体积与目录不一致/)
  /* 没给 bytes 时不比对；没有 fetch → 警告并跳过 */
  assert.deepEqual((await preflightInstall(app({ bytes: undefined }), { fetchImpl, readDshVersion: () => null })).warnings, [])
  const noFetch = await preflightInstall(app(), { fetchImpl: null, readDshVersion: () => null })
  assert.equal(noFetch.head, null)
  assert.match(noFetch.warnings[0], /没有 fetch/)
})

test('预检：HEAD 404 / 内容为空 → DOWNLOAD_FAILED；网络错误 / 超时 / 405 → 警告不阻断', async () => {
  await assert.rejects(() => preflightInstall(app(), { fetchImpl: makeFetch({ head: { '*': { status: 404 } } }), readDshVersion: () => null }), (e) => e.code === 'DOWNLOAD_FAILED' && /404/.test(e.message))
  await assert.rejects(() => preflightInstall(app(), { fetchImpl: makeFetch({ head: { '*': { length: 0 } } }), readDshVersion: () => null }), (e) => e.code === 'DOWNLOAD_FAILED' && /content-length: 0/.test(e.message))
  for (const [label, head, pattern] of [
    ['网络错误', { throw: new Error('ECONNRESET') }, /ECONNRESET/],
    ['405', { status: 405 }, /HTTP 405/],
    ['503', { status: 503 }, /HTTP 503/],
  ]) {
    const r = await preflightInstall(app(), { fetchImpl: makeFetch({ head: { '*': head } }), readDshVersion: () => null })
    assert.equal(r.head, null, label)
    assert.match(r.warnings[0], pattern, label)
  }
  /* fetch 永不返回 → headTimeoutMs 后放行（警告） */
  const hang = () => new Promise(() => {})
  const r = await preflightInstall(app(), { fetchImpl: hang, headTimeoutMs: 20, readDshVersion: () => null, log: quiet })
  assert.match(r.warnings[0], /HEAD 预检失败/)
})

test('预检：engines.dsh 不满足 → INCOMPATIBLE_DSH（带 required/running）；满足/读不到版本 → 记录或注明', async () => {
  const need = app({ engines: { dsh: '^2.0.0' } })
  await assert.rejects(() => preflightInstall(need, { fetchImpl: HEAD_OK, readDshVersion: () => '1.9.9' }), (e) => e.code === 'INCOMPATIBLE_DSH' && e.required === '^2.0.0' && e.running === '1.9.9' && /当前运行 1\.9\.9/.test(e.message))
  const fine = await preflightInstall(need, { fetchImpl: HEAD_OK, readDshVersion: () => '2.3.0' })
  assert.deepEqual(fine.engines, { dsh: '^2.0.0', running: '2.3.0', satisfied: true })
  const unknown = await preflightInstall(need, { fetchImpl: HEAD_OK, readDshVersion: () => null })
  assert.deepEqual(unknown.engines, { dsh: '^2.0.0', running: null, satisfied: null })
  assert.match(unknown.warnings.at(-1), /读不到运行中的 DSH 版本/)
  assert.equal((await preflightInstall(app(), { fetchImpl: HEAD_OK, readDshVersion: () => null })).engines, null, '没有 engines 要求 → null')
})

test('① install：预检 → dsh plugin --profile test add <tarball>（注入 spawn；DSH_HOME/cwd）→ 校验 → 记录', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const { spawn, calls } = makeDshCli(p)
  const backend = createUrlBackend({ profileDir: p.profileDir, spawn, dshBin: 'dsh', log: quiet })
  const stages = []
  const record = await backend.install(app(), { report: (s, pct, extra) => stages.push([s, pct, extra]), fetchImpl: HEAD_OK })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, 'dsh')
  assert.deepEqual(calls[0].args.slice(0, 4), ['plugin', '--profile', 'test', 'add'])
  assert.equal(calls[0].args[4], TGZ('fake', '1.0.0'))
  assert.equal(calls[0].opts.cwd, p.profileDir)
  assert.equal(calls[0].opts.env.DSH_HOME, p.root)
  assert.equal(record.backend, 'capyclaw-url')
  assert.equal(record.simulated, undefined, '不再有 simulated 字段')
  assert.equal(record.needsRestart, true)
  assert.equal(record.hotEffectConfirmed, false)
  assert.equal(record.restartReason, 'no-plugin-manager', '无 pluginManager 时回退 CLI，并注明原因')
  assert.equal(backend.hotApply, false)
  assert.equal(record.profile, p.profileDir)
  assert.equal(record.package, '@capyclaw/fake')
  assert.equal(record.version, '1.0.0')
  assert.equal(record.command, `dsh plugin --profile test add ${TGZ('fake', '1.0.0')}`)
  assert.ok(record.stdout.includes('+ @capyclaw/fake'))
  assert.ok(record.stdout.length <= 2000 && record.stderr.length <= 2000)
  assert.equal(typeof record.durationMs, 'number')
  assert.deepEqual(record.steps.map((s) => s.step), ['preflight', 'run', 'verify'])
  assert.equal(record.verify.ok, true)
  assert.equal(record.verify.actualVersion, '1.0.0')
  assert.deepEqual(record.verify.bundles, ['@capyclaw/fake'])
  assert.deepEqual([...new Set(stages.map((s) => s[0]))], ['预检', '运行 dsh plugin add', '校验', '完成'], '进度回调按阶段去重')
  const pcts = stages.map((s) => s[1])
  assert.equal(pcts[0], 5)
  assert.deepEqual(pcts.slice(-2), [95, 100], '校验 95 → 完成 100')
  assert.ok(pcts.every((p, i) => p <= 100 && (i === 0 || p >= pcts[i - 1])), `进度百分比单调不减：${pcts}`)
  assert.ok(stages.find((s) => s[2]?.command)?.[2].command.startsWith('dsh plugin --profile test add'), '发命令那一步带 command')
  assert.equal(backend.canInstall(app()), true)
  assert.equal(backend.canInstall({ install: { backend: 'local-demo' } }), false)
  assert.equal(backend.canInstall({ install: { backend: 'capyclaw-url' } }), false, '缺 tarball 不可装')
  /* preview（只读） */
  const pv = backend.preview(app(), { dataDirs: [{ scope: 'home', path: 'd' }] })
  assert.equal(pv.package, '@capyclaw/fake'); assert.equal(pv.bytes, 1000); assert.equal(pv.profile, p.profileDir)
  assert.deepEqual(pv.writes, ['node_modules/<pkg>', 'package.json dependencies', 'dsh.profile.bundles'])
  assert.equal(pv.hotApply, false, '未注入 pluginManager：preview.hotApply=false')
  assert.equal(calls.length, 1, 'preview 不发命令')
})

test('①b Windows：dshBin 以 .cmd 结尾时经 cmd.exe /d /s /c 包装；真实 exe 不包装', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const { spawn, calls } = makeDshCli(p)
  const backend = createUrlBackend({ profileDir: p.profileDir, spawn, dshBin: 'C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd', log: quiet })
  await backend.install(app(), { fetchImpl: HEAD_OK })
  if (process.platform === 'win32') {
    assert.match(calls[0].cmd, /cmd(\.exe)?$/i)
    assert.deepEqual(calls[0].args.slice(0, 3), ['/d', '/s', '/c'])
    assert.match(calls[0].args[3], /^""C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh\.cmd" plugin --profile test add https:\/\/capyclaw\.com\//)
    assert.equal(calls[0].opts.windowsVerbatimArguments, true)
  } else {
    assert.equal(calls[0].cmd, 'C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd')
    assert.equal(calls[0].opts.windowsVerbatimArguments, false)
  }
  const cli2 = makeDshCli(p)
  const b2 = createUrlBackend({ profileDir: p.profileDir, spawn: cli2.spawn, dshBin: 'C:\\...\\dsh.exe', log: quiet })
  await b2.install(app({ version: '1.1.0' }), { fetchImpl: HEAD_OK })
  assert.equal(cli2.calls[0].cmd, 'C:\\...\\dsh.exe')
  assert.equal(cli2.calls[0].args[0], 'plugin')
})

test('② 校验未通过 → VERIFY_FAILED，自动 remove 回滚（带实际查到的值）', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  /* 命令成功退出但只把错的版本放进 node_modules、没启用 → 校验失败；回滚 remove 时清掉包。 */
  const calls = []
  const spawnNoBundle = (cmd, args, opts) => {
    const line = args.map(String).join(' ')
    calls.push(line)
    const child = { stdout: { on() {} }, stderr: { on() {} }, on(ev, fn) { if (ev === 'close') queueMicrotask(() => fn(0)); return child }, kill() {} }
    if (/\badd\b/.test(line)) p.putPkg('@capyclaw/fake', { version: '0.9.0' })
    else if (/\bremove\b/.test(line)) p.removePkg('@capyclaw/fake')
    return child
  }
  const b2 = createUrlBackend({ profileDir: p.profileDir, spawn: spawnNoBundle, dshBin: 'dsh', log: quiet })
  await assert.rejects(() => b2.install(app(), { fetchImpl: HEAD_OK }), (e) => {
    assert.equal(e.code, 'VERIFY_FAILED')
    assert.match(e.message, /已自动回滚/)
    assert.match(e.message, /版本不符：目录 1\.0\.0，实际 0\.9\.0/)
    assert.equal(e.verify.ok, false)
    assert.equal(e.rollback.ok, true)
    assert.equal(e.rollback.command, 'dsh plugin --profile test remove @capyclaw/fake')
    return true
  })
  assert.equal(calls.filter((l) => /\bremove\b/.test(l)).length, 1, '调用了一次回滚 remove')
  assert.equal(p.hasPkg('@capyclaw/fake'), false, '校验失败已自动回滚')
})

test('③ 缺 spawn → NO_EXEC_PORT（不发命令、不预检）；spawn ENOENT → DSH_CLI_MISSING；退出非 0 → DSH_CLI_FAILED', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const noPort = createUrlBackend({ profileDir: p.profileDir, log: quiet })
  await assert.rejects(() => noPort.install(app(), { fetchImpl: HEAD_OK }), (e) => e.code === 'NO_EXEC_PORT')
  await assert.rejects(() => noPort.uninstall(app(), { package: '@capyclaw/fake-suite' }), (e) => e.code === 'NO_EXEC_PORT')
  /* 宿主端口先于预检：缺端口时不应发 HEAD */
  const f = makeFetch()
  await assert.rejects(() => noPort.install(app(), { fetchImpl: f }), (e) => e.code === 'NO_EXEC_PORT')

  const missing = () => ({ stdout: { on() {} }, stderr: { on() {} }, on(ev, fn) { if (ev === 'error') queueMicrotask(() => fn(Object.assign(new Error('spawn dsh ENOENT'), { code: 'ENOENT' }))); return this }, kill() {} })
  await assert.rejects(() => createUrlBackend({ profileDir: p.profileDir, spawn: missing, log: quiet }).install(app(), { fetchImpl: HEAD_OK }), (e) => e.code === 'DSH_CLI_MISSING' && /DSH_CLI/.test(e.message))
  const failed = () => ({ stdout: { on() {} }, stderr: { on(_e, fn) { fn(Buffer.from('dsh: installation rejected: Plugin @capyclaw/fake-suite@1.0.0 is incompatible with dsh 0.2.2: requirements {"engines.dsh":"^0.3.0"}\ndsh: to accept the risk, run: dsh plugin --profile test allow-version @capyclaw/fake-suite@1.0.0 --dsh-version 0.2.2 --accept-risk\ndsh: restored package.json, pnpm-lock.yaml, and node_modules.\n')) } }, on(ev, fn) { if (ev === 'close') queueMicrotask(() => fn(2)); return this }, kill() {} })
  await assert.rejects(() => createUrlBackend({ profileDir: p.profileDir, spawn: failed, log: quiet }).install(app(), { fetchImpl: HEAD_OK }), (e) => e.code === 'INCOMPATIBLE_DSH' && e.exitCode === 2 && e.retryable === false && e.restored === true && /allow-version/.test(e.remedy) && /incompatible/.test(e.message))
})

test('④ 超时 → DSH_CLI_TIMEOUT（kill 子进程）', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  let killed = 0
  const spawn = () => ({ stdout: { on() {} }, stderr: { on() {} }, on() { return this }, kill() { killed++ } })
  const backend = createUrlBackend({ profileDir: p.profileDir, spawn, timeoutMs: 10, log: quiet })
  await assert.rejects(() => backend.install(app(), { fetchImpl: HEAD_OK }), (e) => e.code === 'DSH_CLI_TIMEOUT')
  assert.equal(killed, 1)
})

test('⑤ uninstall：dsh plugin --profile test remove <package> → 校验包已移除；没移除 → VERIFY_FAILED；缺 package → BAD_ARGUMENT', async (t) => {
  const p = makeProfile({ bundles: ['@capyclaw/fake'] }); t.after(p.clean)
  p.putPkg('@capyclaw/fake')
  const { spawn, calls } = makeDshCli(p)
  const backend = createUrlBackend({ profileDir: p.profileDir, spawn, dshBin: 'dsh', log: quiet })
  const rec = await backend.uninstall(app(), { package: '@capyclaw/fake' })
  assert.deepEqual(calls[0].args, ['plugin', '--profile', 'test', 'remove', '@capyclaw/fake'])
  assert.deepEqual(rec.removed, ['plugin:@capyclaw/fake'])
  assert.equal(rec.needsRestart, true)
  assert.equal(rec.hotEffectConfirmed, false)
  assert.equal(rec.restartReason, 'no-plugin-manager')
  assert.equal(rec.verify.ok, true)
  assert.equal(p.hasPkg('@capyclaw/fake'), false)
  assert.equal(p.pkg().dsh.profile.bundles.includes('@capyclaw/fake'), false)
  const calls2 = calls.length
  await assert.rejects(() => backend.uninstall({ id: 'x' }, {}), (e) => e.code === 'BAD_ARGUMENT')
  assert.equal(calls.length, calls2)
  /* 命令退出 0 但包还在 → VERIFY_FAILED */
  p.putPkg('@capyclaw/fake')
  const noop = () => ({ stdout: { on() {} }, stderr: { on() {} }, on(ev, fn) { if (ev === 'close') queueMicrotask(() => fn(0)); return this }, kill() {} })
  await assert.rejects(() => createUrlBackend({ profileDir: p.profileDir, spawn: noop, log: quiet }).uninstall(app(), { package: '@capyclaw/fake' }), (e) => e.code === 'VERIFY_FAILED' && /仍在 node_modules/.test(e.message))
  assert.deepEqual(await verifyRemoved('@capyclaw/fake', { profileDir: p.profileDir }), { ok: false, package: '@capyclaw/fake', stillInstalled: true, stillEnabled: false, problems: ['@capyclaw/fake 仍在 node_modules'] })
  /* verifyRemoved 读不到 profile → 不 ok 且注明 */
  assert.equal((await verifyRemoved('@capyclaw/x', { profileDir: null })).ok, false)
})

function storeAt(p, apps, cli, { fetchImpl = HEAD_OK, ...extra } = {}) {
  const sources = createRegistry(); sources.register(fakeSource(apps))
  const backends = createRegistry(); backends.register(createUrlBackend({ profileDir: p.profileDir, spawn: cli.spawn, dshBin: 'dsh', log: quiet }))
  return createStore({ sources, backends, profileDir: p.profileDir, statePath: path.join(p.root, 'state.json'), fetchImpl, log: quiet, ...extra })
}

test('⑥ store：安装以 profile 为准——installPreview → install（enabled）→ ALREADY_INSTALLED → uninstallPreview → uninstall；NO_PACKAGE', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const cli = makeDshCli(p)
  const store = storeAt(p, [app({ downloads: 5, views: 2 }), urlApp('demo', { install: { backend: 'local-demo' } })], cli)
  assert.equal((await store.getApp('fake')).installState, 'not-installed')
  assert.equal((await store.getApp('fake')).installed, false)
  await assert.rejects(() => store.install('demo'), (e) => e.code === 'NO_PACKAGE')
  const pv = await store.installPreview('fake')
  assert.equal(pv.installable, true); assert.equal(pv.code, null)
  assert.equal(pv.package, '@capyclaw/fake'); assert.equal(pv.tarball, TGZ('fake', '1.0.0')); assert.equal(pv.profile, p.profileDir)
  assert.deepEqual(pv.writes, ['node_modules/<pkg>', 'package.json dependencies', 'dsh.profile.bundles'])
  assert.deepEqual(pv.tools, ['fake_run'])
  const pvDemo = await store.installPreview('demo')
  assert.equal(pvDemo.installable, false); assert.equal(pvDemo.code, 'NO_PACKAGE')
  await assert.rejects(() => store.installPreview('zzz'), (e) => e.code === 'NOT_FOUND')

  const { app: installed, record } = await store.install('fake')
  assert.equal(installed.installed, true)
  assert.equal(installed.installState, 'enabled', 'profile 里已启用且包在 → enabled（不看记录时间）')
  assert.equal(p.hasPkg('@capyclaw/fake'), true)
  assert.ok(p.pkg().dsh.profile.bundles.includes('@capyclaw/fake'))
  assert.equal(record.needsRestart, true, '回执照实标注需重启宿主加载新插件')
  assert.deepEqual(record.dataDirs, [])
  const pvAfter = await store.installPreview('fake')
  assert.equal(pvAfter.code, 'ALREADY_INSTALLED')
  assert.equal(pvAfter.installable, false)
  assert.equal(pvAfter.app.installState, 'enabled')
  assert.equal((await store.getApp('fake')).installed, true)
  assert.equal((await store.getApp('fake')).installState, 'enabled')
  assert.deepEqual((await store.snapshot()).installed, { fake: { installState: 'enabled' } })
  assert.deepEqual((await store.snapshot()).order, ['fake'])
  await assert.rejects(() => store.install('fake'), (e) => e.code === 'ALREADY_INSTALLED')

  const up = await store.uninstallPreview('fake')
  assert.equal(up.package, '@capyclaw/fake')
  assert.equal(up.protected, false); assert.equal(up.reason, null)
  assert.deepEqual(up.dependents, [])
  assert.equal(up.profileReadable, true)
  assert.deepEqual(up.removes, ['node_modules/@capyclaw/fake', 'package.json dependencies', 'dsh.profile.bundles'])
  assert.deepEqual(up.wallIds, ['fake-workbench'])
  assert.equal(up.hotApply, false, '未注入 pluginManager：卸载预览 hotApply=false')
  assert.equal(up.needsRestart, undefined, '预览不再硬编码 needsRestart')
  assert.equal(up.needsRestartNote, '支持 HMR 热重载时立即生效；否则重启 DSH 后生效')
  const un = await store.uninstall('fake')
  assert.equal(un.needsRestart, true)
  assert.equal(un.hotEffectConfirmed, false)
  assert.equal(un.restartReason, 'no-plugin-manager')
  assert.equal(un.needsRestartNote, undefined, '实际卸载回执不再带旧的固定文案')
  assert.equal((await store.getApp('fake')).installState, 'not-installed')
  assert.equal((await store.getApp('fake')).installed, false)
  await assert.rejects(() => store.uninstall('fake'), (e) => e.code === 'NOT_INSTALLED')
  await assert.rejects(() => store.uninstallPreview('fake'), (e) => e.code === 'NOT_INSTALLED', '未安装（profile 没有）→ 卸载预览 NOT_INSTALLED')
  await assert.rejects(() => store.uninstallPreview('zzz'), (e) => e.code === 'NOT_FOUND')
  assert.equal(JSON.parse(readFileSync(path.join(p.root, 'state.json'), 'utf8')).installed.fake, undefined)
  assert.equal(cli.calls.at(-1).args.at(-1), '@capyclaw/fake')
  /* 卸载后立刻各面一致：可再装（不再 ALREADY_INSTALLED / NOT_INSTALLED） */
  assert.equal((await store.installPreview('fake')).code, null)
  assert.equal((await store.installPreview('fake')).installable, true)
  assert.deepEqual((await store.snapshot()).installed.fake, undefined)
  assert.deepEqual((await store.snapshot()).order, [])
  assert.deepEqual(await store.listApps({ installedOnly: true }), [])
  /* 卸载后手写一行残留记录到 state.json（非 simulated）→ 重新读取仍是 not-installed */
  const sf = path.join(p.root, 'state.json')
  const cur = JSON.parse(readFileSync(sf, 'utf8'))
  cur.installed.fake = { appId: 'fake', backend: 'capyclaw-url', package: '@capyclaw/fake', installedAt: new Date().toISOString() }
  cur.order = ['fake']
  writeFileSync(sf, JSON.stringify(cur), 'utf8')
  /* 已载入的 store 内存里没有这条手写记录（不读 state.json 判定）；新开的 store 读到它 → 仍只作历史，不改任何状态 */
  assert.equal((await store.getApp('fake')).installed, false)
  assert.equal((await store.getApp('fake')).installState, 'not-installed')
  const reopened = storeAt(p, [app({ downloads: 5, views: 2 }), urlApp('demo', { install: { backend: 'local-demo' } })], cli)
  assert.ok((await reopened.snapshot()).installRecords.fake, '手写的残留记录只在 installRecords 历史里出现')
  assert.equal((await reopened.getApp('fake')).installed, false)
  assert.equal((await reopened.getApp('fake')).installState, 'not-installed')
  assert.equal((await reopened.getApp('fake')).installRecord.package, '@capyclaw/fake')
  assert.deepEqual((await reopened.snapshot()).installed, {})
  assert.deepEqual((await reopened.snapshot()).order, [])
  assert.equal((await reopened.installPreview('fake')).code, null)
  assert.equal((await reopened.installPreview('fake')).installable, true)
  await assert.rejects(() => reopened.uninstall('fake'), (e) => e.code === 'NOT_INSTALLED')
  await assert.rejects(() => store.uninstall('fake'), (e) => e.code === 'NOT_INSTALLED')
})

test('⑦ store：profile 里已启用但没有商店记录的 app 也算已安装（enabled）；disabled / broken；读不到 profile → unknown', async (t) => {
  const p = makeProfile({ bundles: ['@capyclaw/fake', 'sculta', 'broken'] }); t.after(p.clean)
  p.putPkg('@capyclaw/fake')
  p.putPkg('sculta')
  p.putPkg('@capyclaw/ppt')
  const store = storeAt(p, [app(), urlApp('sculta'), urlApp('broken'), urlApp('ppt')], makeDshCli(p))
  const states = Object.fromEntries((await store.listApps()).map((a) => [a.id, a.installState]))
  assert.deepEqual(states, { fake: 'enabled', sculta: 'enabled', broken: 'broken', ppt: 'disabled' })
  assert.deepEqual((await store.listApps({ installedOnly: true })).map((a) => a.id), ['fake', 'sculta', 'broken', 'ppt'])
  assert.equal((await store.getApp('fake')).installRecord, null, '没有商店记录也算已安装')
  await assert.rejects(() => store.install('fake'), (e) => e.code === 'ALREADY_INSTALLED')
  /* 卸载：没有记录时包名取 app.package，命令照跑 */
  const un = await store.uninstall('sculta')
  assert.equal(un.needsRestart, true)
  assert.equal(un.hotEffectConfirmed, false)
  assert.equal(p.hasPkg('sculta'), false)
  /* unknown：没有 profileDir */
  const sources = createRegistry(); sources.register(fakeSource([app()]))
  const backends = createRegistry(); backends.register(createUrlBackend({ profileDir: p.profileDir, spawn: makeDshCli(p).spawn, dshBin: 'dsh', log: quiet }))
  const noProfile = createStore({ sources, backends, statePath: path.join(p.root, 's2.json'), fetchImpl: HEAD_OK, log: quiet })
  assert.deepEqual([((await noProfile.getApp('fake')).installState), ((await noProfile.getApp('fake')).installed)], ['unknown', false])
  assert.deepEqual((await noProfile.snapshot()).installStateSource, { dir: null, readable: false, reason: 'NO_PROFILE_DIR' })
})

test('⑧ 卸载保护：商店自身 → STORE_SELF；有依赖者 → DEPENDENTS（列出依赖者与依据）；预览 protected、卸载被拒且不发命令', async (t) => {
  const p = makeProfile({ bundles: ['@capyclaw/app-store-suite', '@capyclaw/fake', '@capyclaw/dep-a', 'dep-b'] }); t.after(p.clean)
  p.putPkg('@capyclaw/app-store-suite')
  p.putPkg('@capyclaw/fake')
  p.putPkg('@capyclaw/dep-a', { dependencies: { '@capyclaw/fake': '^1.0.0' } })
  p.putPkg('dep-b', { dependencies: { '@capyclaw/core': '^0.1.0' } })
  const store = storeAt(p, [app(), urlApp('app-store', { package: '@capyclaw/app-store-suite' })], makeDshCli(p))
  const self = await store.uninstallPreview('app-store')
  assert.equal(self.protected, true); assert.equal(self.reason, 'STORE_SELF')
  await assert.rejects(() => store.uninstall('app-store'), (e) => e.code === 'STORE_SELF' && /商店自身/.test(e.message))
  const pv = await store.uninstallPreview('fake')
  assert.equal(pv.protected, true)
  assert.equal(pv.reason, 'DEPENDENTS')
  assert.deepEqual(pv.dependents.map((d) => [d.bundle, d.via]), [['@capyclaw/dep-a', ['dependencies']]])
  assert.ok(p.hasPkg('@capyclaw/fake'), '被拒时不发命令')
  await assert.rejects(() => store.uninstall('fake'), (e) => e.code === 'DEPENDENTS' && /@capyclaw\/dep-a/.test(e.message) && e.dependents.length === 1)
  assert.ok(p.hasPkg('@capyclaw/fake'))
  /* 依赖者停用后可卸载 */
  p.setBundles(['@capyclaw/fake', '@capyclaw/app-store-suite'])
  assert.equal((await store.uninstallPreview('fake')).protected, false)
  await store.uninstall('fake')
  assert.equal(p.hasPkg('@capyclaw/fake'), false)
})

test('⑨ 启动迁移：state.json 里 backend=local-demo / simulated:true 的记录被清掉并写回；真实记录保留', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const file = path.join(p.root, 'state.json')
  writeFileSync(file, JSON.stringify({ installed: {
    translate: { appId: 'translate', backend: 'local-demo', simulated: true },
    ink: { appId: 'ink', backend: 'capyclaw-url', simulated: true },
    real: { appId: 'real', backend: 'capyclaw-url', package: '@capyclaw/real-suite' },
  }, order: ['translate', 'ink', 'real'], wallOrder: ['ink-workbench'], wallHidden: [] }), 'utf8')
  const infos = []
  const store = storeAt(p, [urlApp('real')], makeDshCli(p), { log: { ...quiet, info: (m) => infos.push(m) } })
  const snap = await store.snapshot()
  /* profile 里没有 real（只清了模拟记录）→ 投影 installed/order 为空；real 只在历史字段 installRecords */
  assert.deepEqual(snap.installed, {})
  assert.deepEqual(snap.order, [])
  assert.deepEqual(Object.keys(snap.installRecords), ['real'])
  const onDisk = readJson(file)
  assert.deepEqual(Object.keys(onDisk.installed), ['real'], '迁移结果写回文件')
  assert.deepEqual(onDisk.order, ['real'])
  assert.equal(onDisk.wallOrder[0], 'ink-workbench', '墙顺序不在迁移范围')
  assert.ok(infos.some((m) => /清除模拟安装时代/.test(m)))
})

test('⑩ HTTP：预览/安装/卸载/历史接口与错误码状态码；/api/catalog 与 /api/app 带 installState；浏览上报 fire-and-forget', async (t) => {
  const p = makeProfile({ bundles: ['@capyclaw/app-store-suite'] }); t.after(p.clean)
  p.putPkg('@capyclaw/app-store-suite')
  const hostDir = mkdtempSync(path.join(tmpdir(), 'app-store-http-'))
  const reported = []
  const fetchImpl = makeFetch({ view: (url) => { reported.push(url); return { ok: true, status: 200 } } })
  /* 在线目录：带数字字段（views/size/publishedAt），本地回退目录没有 */
  const online = { apps: [{ ...urlApp('fake', { views: 7, downloads: 3, size: { packed: 1000, unpacked: 5000, files: 12 }, publishedAt: '2026-12-01T00:00:00.000Z', statsAt: '2026-12-17T00:00:00.000Z', statsMethod: 'registry 下载计数' }) }, urlApp('zeta', { views: 9, downloads: 3 }), urlApp('alpha', { views: 9, downloads: 3 }), urlApp('demo', { install: { backend: 'local-demo' } })] }
  const catalogFetch = async (url, opts = {}) => {
    if (opts.method === 'HEAD') return fetchImpl(url, opts)
    if (opts.method === 'POST') return fetchImpl(url, opts)
    return { ok: true, status: 200, json: async () => online }
  }
  const cli = makeDshCli(p)
  const wb = createStoreWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), spawn: cli.spawn, config: { statePath: path.join(hostDir, 's.json'), catalogUrl: 'https://test/store/catalog.json', catalogCachePath: path.join(hostDir, 'cache.json'), profileDir: p.profileDir, repoRoot: hostDir, fetchImpl: catalogFetch, log: quiet } })
  const listening = await wb.app.listen({ port: 0, hostDir })
  t.after(async () => { await wb.close() })
  const url = listening.url
  const post = (pth, payload) => fetch(url + pth, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
  const j = async (pth) => (await fetch(url + pth)).json()

  const status = await j('/api/status')
  assert.equal(status.installMode, 'cloud')
  assert.equal(status.hotApply, false)
  assert.deepEqual(status.capabilities, ['installNormalize', 'diagnostics', 'ops', 'catalogSchema', 'permissions'], '未注入 pluginManager 时能力数组保持原样')
  assert.deepEqual(status.backends.map((b) => b.id), ['capyclaw-url'])
  assert.equal(status.backends[0].simulated, undefined)
  assert.equal(status.viewReport.url, 'https://test/store/api/view')
  const cat = await j('/api/catalog')
  assert.equal(cat.apps.some((a) => a.id === 'app-store' || a.package === '@capyclaw/app-store-suite'), false, '本地目录里的自引用条目也被过滤：商店不显示自身')
  assert.ok(cat.apps.find((a) => a.id === 'ink').installState !== undefined, '本地目录其它条目照常合并并带 installState')
  const onlineIds = cat.apps.filter((a) => a.sourceId === 'capyclaw-online').map((a) => a.id)
  assert.deepEqual(onlineIds, ['alpha', 'zeta', 'fake', 'demo'], '下载量同为 3 时按浏览量降序 → 名称；demo 没有数字字段排最后')
  for (const a of cat.apps) assert.ok(typeof a.installState === 'string', `${a.id} 带 installState`)
  const one = (await j('/api/app?id=fake')).app
  assert.equal(one.installState, 'not-installed'); assert.equal(one.views, 7)

  /* 历史：起初为空 */
  const h0 = await j('/api/history')
  assert.deepEqual(h0, { ok: true, history: {}, recent: [] })
  const badView = await post('/api/view', {})
  assert.equal(badView.status, 400)
  /* 打开详情：每次计一次；同一页面会话同一 app 只匿名上报一次 */
  await post('/api/view', { id: 'fake' })
  const v2 = await post('/api/view', { id: 'fake' })
  const v2j = await v2.json()
  assert.equal(v2j.count, 2)
  await post('/api/view', { id: 'ink' })
  await new Promise((r) => setTimeout(r, 30))
  assert.deepEqual(reported.filter((u) => u.endsWith('/api/view')).length, 2, 'fake 两次只报一次 + ink 一次')
  const h1 = await j('/api/history')
  assert.deepEqual(h1.recent, ['ink', 'fake'])
  assert.equal(h1.history.fake.count, 2)

  /* 安装预览 → 安装 → 卸载预览 → 卸载 */
  const ip = await j('/api/install-preview?id=fake')
  assert.equal(ip.installable, true)
  assert.equal(ip.package, '@capyclaw/fake')
  assert.equal((await fetch(url + '/api/install-preview')).status, 400)
  assert.equal((await fetch(url + '/api/install-preview?id=zzz')).status, 404)
  const ipDemo = await j('/api/install-preview?id=demo')
  assert.equal(ipDemo.installable, false); assert.equal(ipDemo.code, 'NO_PACKAGE')
  const noPkg = await post('/api/install', { id: 'demo' })
  assert.equal(noPkg.status, 501)
  assert.equal((await noPkg.json()).code, 'NO_PACKAGE')
  const bad = await post('/api/install', { id: 'zzz' })
  assert.equal(bad.status, 404)
  const ok = await post('/api/install', { id: 'fake' })
  const okj = await ok.json()
  assert.equal(okj.needsRestart, true); assert.equal(okj.hotEffectConfirmed, false); assert.equal(okj.restartReason, 'no-plugin-manager')
  assert.equal(okj.record.backend, 'capyclaw-url')
  assert.equal(okj.app.installed, true)
  assert.equal(okj.app.installState, 'enabled')
  assert.equal(okj.needsRestart, true)
  assert.deepEqual(okj.record.steps.map((s) => s.step), ['preflight', 'run', 'verify'])
  /* 装完同一时刻各面一致：/api/app、/api/catalog、/api/state、/api/install-preview、/api/uninstall-preview 全部「已安装」 */
  const detail0 = await j('/api/app?id=fake')
  assert.equal(detail0.app.installed, true)
  assert.equal(detail0.app.installState, 'enabled')
  const cat1 = await j('/api/catalog')
  assert.equal(cat1.apps.find((a) => a.id === 'fake').installed, true)
  assert.equal(cat1.apps.find((a) => a.id === 'fake').installState, 'enabled')
  assert.deepEqual((await j('/api/catalog?installedOnly=1')).apps.map((a) => a.id).sort(), ['fake'], 'installedOnly 只列目录里已安装的 app（商店自身已过滤）')
  const st1 = await j('/api/state')
  assert.deepEqual(Object.keys(st1.installed).sort(), ['fake'])
  assert.deepEqual(st1.order, ['fake'])
  const ipInstalled = await j('/api/install-preview?id=fake')
  assert.equal(ipInstalled.installable, false); assert.equal(ipInstalled.code, 'ALREADY_INSTALLED')
  assert.equal((await j('/api/uninstall-preview?id=fake')).ok, true)
  const dup = await post('/api/install', { id: 'fake' })
  assert.equal(dup.status, 409); assert.equal((await dup.json()).code, 'ALREADY_INSTALLED')
  const detail = await j('/api/app?id=fake')
  assert.equal(detail.app.installed, true)
  assert.equal(detail.app.installState, 'enabled')
  assert.equal(detail.app.installRecord.command, okj.record.command)
  const up = await j('/api/uninstall-preview?id=fake')
  assert.equal(up.ok, true); assert.equal(up.protected, false); assert.equal(up.package, '@capyclaw/fake')
  /* 商店自身已退役并被目录过滤：HTTP 面按「目录中没有这个 app」404 处理；STORE_SELF 保护仍由 store 单测 ⑧ 覆盖（伪造目录含 app-store 时拒绝卸载） */
  assert.equal((await fetch(url + '/api/uninstall-preview?id=app-store')).status, 404)
  const selfUn = await post('/api/uninstall', { id: 'app-store' })
  assert.equal(selfUn.status, 404); assert.equal((await selfUn.json()).code, 'NOT_FOUND')
  const badPurge = await post('/api/uninstall', { id: 'fake', purgeData: 'yes' })
  assert.equal(badPurge.status, 400)
  const removed = await post('/api/uninstall', { id: 'fake', purgeData: true })
  const removedJ = await removed.json()
  assert.equal(removedJ.needsRestart, true)
  assert.equal(removedJ.hotEffectConfirmed, false)
  assert.equal(removedJ.restartReason, 'no-plugin-manager')
  assert.equal(p.hasPkg('@capyclaw/fake'), false)
  const notInst = await post('/api/uninstall', { id: 'fake' })
  assert.equal(notInst.status, 409); assert.equal((await notInst.json()).code, 'NOT_INSTALLED')
  /* 卸载后同一时刻各面一致：立刻回到「未安装/可安装」 */
  assert.equal((await j('/api/app?id=fake')).app.installed, false)
  assert.equal((await j('/api/app?id=fake')).app.installState, 'not-installed')
  const catAfter = await j('/api/catalog')
  assert.equal(catAfter.apps.find((a) => a.id === 'fake').installed, false)
  assert.equal(catAfter.apps.find((a) => a.id === 'fake').installState, 'not-installed')
  assert.deepEqual((await j('/api/catalog?installedOnly=1')).apps.map((a) => a.id), [])
  const stAfter = await j('/api/state')
  assert.deepEqual(Object.keys(stAfter.installed), [])
  assert.ok(!stAfter.order.includes('fake'))
  const ipAfter = await j('/api/install-preview?id=fake')
  assert.equal(ipAfter.installable, true); assert.equal(ipAfter.code, null)
  assert.equal((await fetch(url + '/api/uninstall-preview?id=fake')).status, 409)
  assert.equal((await (await fetch(url + '/api/uninstall-preview?id=fake')).json()).code, 'NOT_INSTALLED')

  /* 浏览上报可关：reportViews:false 不报；catalogUrl 关闭时没有上报地址 */
  const wb2 = createStoreWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), config: { statePath: path.join(hostDir, 's2.json'), catalogUrl: 'https://test/catalog.json', catalogCachePath: null, profileDir: p.profileDir, repoRoot: hostDir, fetchImpl: catalogFetch, reportViews: false, log: quiet } })
  t.after(async () => { await wb2.close() })
  const before = reported.length
  await wb2.store.recordView('fake')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(reported.length, before)
  const wb3 = createStoreWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), config: { statePath: path.join(hostDir, 's3.json'), catalogUrl: false, profileDir: p.profileDir, repoRoot: hostDir, log: quiet } })
  t.after(async () => { await wb3.close() })
  assert.equal((await wb3.store.snapshot()).sources.map((s) => s.id).join(), 'local', '关闭在线源只剩本地目录 local')
  assert.ok((await wb3.store.recordView('ink')).count >= 1)
  assert.ok((await wb3.store.history()).recent.includes('ink'), '没有上报地址时仍记本地历史（本地目录条目）')
})

test('⑪ 上报工具函数：viewReportUrl 换尾；reportView 失败静默返回 false、超时不悬挂', async () => {
  assert.equal(viewReportUrl('https://capyclaw.com/store/catalog.json'), 'https://capyclaw.com/store/api/view')
  assert.equal(viewReportUrl('https://x/store/catalog.json?x=1'), 'https://x/store/api/view?x=1')
  assert.equal(viewReportUrl('https://x/store/index'), 'https://x/store/api/view')
  assert.equal(viewReportUrl('https://x/store/catalog.json?a=1#top'), 'https://x/store/api/view?a=1#top', 'query/hash 透传')
  assert.equal(viewReportUrl('https://x/store/'), 'https://x/store/api/view')
  assert.equal(viewReportUrl('https://x/store/index#frag'), 'https://x/store/api/view#frag')
  assert.equal(viewReportUrl('https://capyclaw.com/api/client/dsh-market/index.json'), null, '新市场索引没有 /api/view 上报端点')
  assert.equal(DEFAULT_CATALOG_URL, 'https://capyclaw.com/api/client/dsh-market/index.json')
  assert.equal(viewReportUrl(DEFAULT_CATALOG_URL), null, '缺省在线目录不上报')
  assert.equal(viewReportUrl('https://x/other/catalog.json'), null, '非旧商店地址不猜上报路径')
  assert.equal(viewReportUrl('https://capyclaw.com/api/client/dsh-market/index.json?x=1#y'), null)
  assert.equal(viewReportUrl(false), null)
  assert.equal(await reportView('https://x/api/view', 'fake', { fetchImpl: async () => { throw new Error('down') }, log: quiet }), false)
  assert.equal(await reportView(null, 'fake', { fetchImpl: HEAD_OK, log: quiet }), false)
  const seen = []
  assert.equal(await reportView('https://x/api/view', 'fake', { fetchImpl: async (u, o) => { seen.push([u, o]); return { ok: true } }, log: quiet }), true)
  assert.equal(seen[0][0], 'https://x/api/view')
  assert.equal(seen[0][1].method, 'POST')
  assert.deepEqual(JSON.parse(seen[0][1].body), { id: 'fake' })
  assert.equal(await reportView('https://x/api/view', 'fake', { fetchImpl: () => new Promise(() => {}), timeoutMs: 20, log: quiet }), false)
})

test('本地回退目录：只含文字元数据（无 downloads/rating/updatedAt），源 id=local；没有模拟后端导出', async () => {
  const src = createLocalSource()
  assert.equal(src.id, 'local')
  assert.equal(src.title, '本地目录')
  const apps = await src.listApps()
  assert.equal(apps.length, 17, 'catalog.json 18 条里过滤掉已退役的商店自身（@capyclaw/app-store-suite）')
  assert.ok(!apps.some((a) => a.id === 'app-store' || a.package === '@capyclaw/app-store-suite'), '本地源不返回商店自身')
  assert.equal(await src.getApp('app-store'), null, 'getApp 也查不到商店自身')
  assert.ok(apps.every((a) => a.sourceId === 'local'))
  for (const a of apps) for (const k of ['downloads', 'rating', 'updatedAt']) assert.equal(k in a, false, `${a.id} 不应有 ${k}`)
  assert.deepEqual(apps.filter((a) => a.install?.backend === 'local-demo'), [], '本地目录不再有 local-demo 模拟安装标记')
  assert.deepEqual(apps.filter((a) => !a.install?.tarball).map((a) => a.id), ['ink'], '没有可安装包的条目（git-desk / translate 占位条目已下架，待真实套件发布后再登记）')
  const sources = await import('../lib/sources.mjs')
  assert.equal(sources.createLocalDemoBackend, undefined)
  assert.equal(sources.createLocalDemoSource, undefined)
  assert.equal(readdirSync(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'lib')).includes('install-state.mjs'), true)
})

/* ---------- 宿主 pluginManager 热应用（DSH 0.3.0-rc.5+ 自带 HMR）---------- */

/** 用假宿主 pluginManager 的临时 profile 建 store（不注入 CLI spawn：若误走 CLI 会报 NO_EXEC_PORT）。 */
function hotStore(p, manager, apps = [app()]) {
  const sources = createRegistry(); sources.register(fakeSource(apps))
  const backends = createRegistry(); backends.register(createUrlBackend({ profileDir: p.profileDir, pluginManager: manager, log: quiet }))
  return createStore({ sources, backends, profileDir: p.profileDir, statePath: path.join(p.root, 'hot-state.json'), fetchImpl: HEAD_OK, log: quiet })
}

/** 在 profile 里真装一个包（node_modules + dependencies + bundles），让 manager 的 restart-required 回执也能通过校验。 */
function seedInstalled(p, name, spec, version = '1.0.0') {
  p.putPkg(name, { version })
  const pj = p.pkg()
  if (!pj.dependencies) pj.dependencies = {}
  pj.dependencies[name] = spec
  if (!pj.dsh.profile.bundles.includes(name)) pj.dsh.profile.bundles.push(name)
  writeFileSync(path.join(p.profileDir, 'package.json'), JSON.stringify(pj, null, 2))
}

/** 起一个带 fake pluginManager 的真实 HTTP workbench。 */
async function hotWorkbench(t, p, manager, apps = [app()]) {
  const hostDir = mkdtempSync(path.join(tmpdir(), 'app-store-hot-http-'))
  const catalogPath = path.join(hostDir, 'catalog.json')
  writeFileSync(catalogPath, JSON.stringify({ source: { id: 'test' }, apps }))
  let spawnCalls = 0
  const wb = createStoreWorkbench({
    toolHost: createToolHost({}), serviceHost: createServiceHost({}),
    spawn: () => { spawnCalls++; throw new Error('不应调用 spawn/CLI') },
    pluginManager: manager,
    config: { statePath: path.join(hostDir, 's.json'), catalogUrl: false, catalogPath, repoRoot: hostDir, profileDir: p.profileDir, fetchImpl: HEAD_OK, log: quiet },
  })
  const listening = await wb.app.listen({ port: 0, hostDir })
  t.after(async () => { await wb.close() })
  const base = listening.url
  return {
    get spawnCalls() { return spawnCalls },
    get: async (pth) => (await fetch(base + pth)).json(),
    post: async (pth, payload) => {
      const res = await fetch(base + pth, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      return { status: res.status, body: await res.json() }
    },
  }
}

test('⑫ pluginManager 安装 applied：不调用 spawn/CLI；传 tarball + enabled:true + expected{name,version}；needsRestart:false / hotEffectConfirmed:true', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const manager = makePluginManager(p)
  let spawnCalls = 0
  const backend = createUrlBackend({
    profileDir: p.profileDir,
    spawn: () => { spawnCalls++; throw new Error('不应调用 spawn') },
    pluginManager: manager,
    log: quiet,
  })
  assert.equal(backend.hotApply, true)
  const pv = backend.preview(app(), { dataDirs: [] })
  assert.equal(pv.hotApply, true); assert.equal(pv.package, '@capyclaw/fake'); assert.equal(pv.profile, p.profileDir)
  const stages = []
  const record = await backend.install(app(), { report: (s, pct) => stages.push([s, pct]), fetchImpl: HEAD_OK })
  assert.equal(spawnCalls, 0, 'pluginManager 路径不调用 spawn')
  assert.equal(manager.calls.installBundle.length, 1)
  assert.equal(manager.calls.installBundle[0].spec, TGZ('fake', '1.0.0'))
  assert.deepEqual(manager.calls.installBundle[0].options, { enabled: true, expected: { name: '@capyclaw/fake', version: '1.0.0' } })
  assert.equal(record.backend, 'capyclaw-url')
  assert.equal(record.package, '@capyclaw/fake'); assert.equal(record.version, '1.0.0')
  assert.equal(record.application, 'applied')
  assert.equal(record.needsRestart, false); assert.equal(record.hotEffectConfirmed, true); assert.equal(record.restartReason, null)
  assert.equal(record.command, `plugin-manager install ${TGZ('fake', '1.0.0')}`)
  assert.equal(record.stdout, ''); assert.equal(record.stderr, ''); assert.deepEqual(record.warnings, [])
  assert.equal(record.verify.ok, true); assert.equal(record.verify.actualVersion, '1.0.0'); assert.deepEqual(record.verify.bundles, ['@capyclaw/fake'])
  assert.deepEqual(record.steps.map((s) => s.step), ['preflight', 'plugin-manager', 'verify'])
  assert.equal(record.steps.find((s) => s.step === 'plugin-manager').application, 'applied')
  assert.equal(p.hasPkg('@capyclaw/fake'), true)
  assert.ok(p.pkg().dsh.profile.bundles.includes('@capyclaw/fake'))
  assert.deepEqual([...new Set(stages.map((s) => s[0]))], ['预检', '使用宿主插件管理器安装', '校验', '完成'])
  assert.deepEqual(stages.map((s) => s[1]), [5, 10, 95, 100])
})

test('⑬ pluginManager 安装 restart-required：needsRestart:true / hotEffectConfirmed:false / restartReason 与 warnings 透传', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const manager = makePluginManager(p, {
    install: async (spec, options) => {
      seedInstalled(p, options.expected.name, spec, options.expected.version)
      return { application: 'restart-required', restartReason: 'host-module-reload-required', warnings: ['宿主将在重启后加载'] }
    },
  })
  const record = await createUrlBackend({ profileDir: p.profileDir, pluginManager: manager, log: quiet }).install(app(), { fetchImpl: HEAD_OK })
  assert.equal(record.application, 'restart-required')
  assert.equal(record.needsRestart, true)
  assert.equal(record.hotEffectConfirmed, false)
  assert.equal(record.restartReason, 'host-module-reload-required')
  assert.deepEqual(record.warnings, ['宿主将在重启后加载'])
  assert.equal(record.verify.ok, true)
  assert.equal(record.steps.find((s) => s.step === 'plugin-manager').restartReason, 'host-module-reload-required')
})

test('⑭ pluginManager 安装失败：failed/cancelled/reject → PLUGIN_MANAGER_FAILED（带 managerError/application）；错误码映射与对象消息截断', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const base = { profileDir: p.profileDir, log: quiet }
  const run = (handler) => createUrlBackend({ ...base, pluginManager: makePluginManager(p, { install: handler }) }).install(app(), { fetchImpl: HEAD_OK })
  await assert.rejects(() => run(async () => ({ application: 'failed', error: { code: 'bundle-rejected', message: 'DSH 拒绝启用 bundle' } })), (e) => {
    assert.equal(e.code, 'PLUGIN_MANAGER_FAILED')
    assert.match(e.message, /DSH 拒绝启用 bundle/)
    assert.equal(e.application, 'failed')
    assert.equal(e.managerError.code, 'bundle-rejected')
    assert.equal(e.kind, 'plugin-manager')
    assert.deepEqual(e.steps.map((s) => s.step), ['preflight'])
    return true
  })
  assert.equal(p.hasPkg('@capyclaw/fake'), false, '失败不写 profile')
  await assert.rejects(() => run(async () => ({ application: 'cancelled' })), (e) => e.code === 'PLUGIN_MANAGER_FAILED' && e.application === 'cancelled')
  await assert.rejects(() => run(async () => { throw new Error('profile 锁释放失败') }), (e) => e.code === 'PLUGIN_MANAGER_FAILED' && /宿主插件管理器安装失败：profile 锁释放失败/.test(e.message) && e.kind === 'plugin-manager')
  await assert.rejects(() => run(async () => ({ application: 'failed', error: { code: 'host-incompatible', message: '需要更新宿主' } })), (e) => e.code === 'INCOMPATIBLE_DSH' && /需要更新宿主/.test(e.message) && e.application === 'failed')
  await assert.rejects(() => run(async () => ({ application: 'failed', error: { code: 'already-installed', message: '已经安装' } })), (e) => e.code === 'ALREADY_INSTALLED' && /已经安装/.test(e.message))
  await assert.rejects(() => run(async () => ({ application: 'failed', error: { nested: { why: 'x'.repeat(1000) } } })), (e) => e.code === 'PLUGIN_MANAGER_FAILED' && typeof e.message === 'string' && e.message.length <= 600 && e.message.includes('nested'))
  await assert.rejects(() => run(async () => ({})), (e) => e.code === 'PLUGIN_MANAGER_FAILED' && /未知的 application 状态/.test(e.message), '缺 application 不当作成功')
  /* store 层：manager 失败不落安装记录、不写 state.json */
  const store = hotStore(p, makePluginManager(p, { install: async () => ({ application: 'failed', error: { code: 'bundle-rejected', message: '拒绝' } }) }))
  await assert.rejects(() => store.install('fake'), (e) => e.code === 'PLUGIN_MANAGER_FAILED')
  const snap = await store.snapshot()
  assert.equal(snap.installRecords.fake, undefined)
  assert.equal(snap.installed.fake, undefined)
})

test('⑮ pluginManager 安装后校验失败 → VERIFY_FAILED 并尝试 removeBundle 回滚（成功/失败/reject 都记录 rollback）', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const base = { profileDir: p.profileDir, log: quiet }
  /* 管理器声称 applied 但没写入 profile → verify 失败 → removeBundle 回滚成功 */
  const noop = makePluginManager(p, { install: async () => ({ application: 'applied' }) })
  await assert.rejects(() => createUrlBackend({ ...base, pluginManager: noop }).install(app(), { fetchImpl: HEAD_OK }), (e) => {
    assert.equal(e.code, 'VERIFY_FAILED')
    assert.equal(e.verify.ok, false)
    assert.equal(e.rollback.ok, true); assert.equal(e.rollback.application, 'applied')
    assert.match(e.message, /已回滚/)
    return true
  })
  assert.deepEqual(noop.calls.removeBundle, ['@capyclaw/fake'])
  /* 版本不对 + 回滚 removeBundle 返回 failed → rollback.ok:false + error */
  const wrong = makePluginManager(p, {
    install: async () => { p.putPkg('@capyclaw/fake', { version: '0.9.0' }); return { application: 'applied' } },
    remove: async () => ({ application: 'failed', error: { code: 'bundle-in-use', message: 'bundle 正在使用' } }),
  })
  await assert.rejects(() => createUrlBackend({ ...base, pluginManager: wrong }).install(app(), { fetchImpl: HEAD_OK }), (e) => e.code === 'VERIFY_FAILED' && e.rollback.ok === false && /bundle 正在使用/.test(e.rollback.error) && /回滚失败/.test(e.message))
  p.removePkg('@capyclaw/fake')
  /* 回滚 removeBundle 抛错 → rollback.ok:false + error */
  const throwing = makePluginManager(p, {
    install: async () => ({ application: 'applied' }),
    remove: async () => { throw new Error('remove 抛错') },
  })
  await assert.rejects(() => createUrlBackend({ ...base, pluginManager: throwing }).install(app(), { fetchImpl: HEAD_OK }), (e) => e.code === 'VERIFY_FAILED' && e.rollback.ok === false && /remove 抛错/.test(e.rollback.error))
})

test('⑯ pluginManager 卸载 applied 热生效（不调用 CLI）；restart-required；failed/cancelled/reject 抛错；verify 未通过 → VERIFY_FAILED', async (t) => {
  const p = makeProfile({ bundles: ['@deepseek-ai/dsh-base', '@capyclaw/fake'] }); t.after(p.clean)
  p.putPkg('@capyclaw/fake')
  let spawnCalls = 0
  const spawn = () => { spawnCalls++; throw new Error('不应调用 spawn') }
  const manager = makePluginManager(p)
  const backend = createUrlBackend({ profileDir: p.profileDir, spawn, pluginManager: manager, log: quiet })
  const rec = await backend.uninstall(app(), { package: '@capyclaw/fake' })
  assert.equal(spawnCalls, 0)
  assert.deepEqual(manager.calls.removeBundle, ['@capyclaw/fake'])
  assert.equal(rec.application, 'applied')
  assert.equal(rec.needsRestart, false); assert.equal(rec.hotEffectConfirmed, true); assert.equal(rec.restartReason, null)
  assert.equal(rec.command, 'plugin-manager remove @capyclaw/fake')
  assert.equal(rec.stdout, ''); assert.equal(rec.stderr, '')
  assert.equal(rec.verify.ok, true); assert.deepEqual(rec.removed, ['plugin:@capyclaw/fake']); assert.deepEqual(rec.warnings, [])
  assert.equal(p.hasPkg('@capyclaw/fake'), false)
  assert.equal(p.pkg().dsh.profile.bundles.includes('@capyclaw/fake'), false)

  /* restart-required：已写盘但需重启 */
  seedInstalled(p, '@capyclaw/fake', TGZ('fake', '1.0.0'))
  const restart = makePluginManager(p, {
    remove: async (name) => {
      p.removePkg(name)
      const pj = p.pkg(); delete pj.dependencies[name]
      pj.dsh.profile.bundles = pj.dsh.profile.bundles.filter((b) => b !== name)
      writeFileSync(path.join(p.profileDir, 'package.json'), JSON.stringify(pj, null, 2))
      return { application: 'restart-required', restartReason: 'restart-after-remove', warnings: ['需重启'] }
    },
  })
  const rr = await createUrlBackend({ profileDir: p.profileDir, spawn, pluginManager: restart, log: quiet }).uninstall(app(), { package: '@capyclaw/fake' })
  assert.equal(rr.application, 'restart-required'); assert.equal(rr.needsRestart, true); assert.equal(rr.hotEffectConfirmed, false)
  assert.equal(rr.restartReason, 'restart-after-remove'); assert.deepEqual(rr.warnings, ['需重启']); assert.equal(rr.verify.ok, true)

  /* failed / cancelled / reject */
  seedInstalled(p, '@capyclaw/fake', TGZ('fake', '1.0.0'))
  const failed = makePluginManager(p, { remove: async () => ({ application: 'failed', error: { code: 'bundle-in-use', message: 'bundle 被宿主占用' } }) })
  await assert.rejects(() => createUrlBackend({ profileDir: p.profileDir, spawn, pluginManager: failed, log: quiet }).uninstall(app(), { package: '@capyclaw/fake' }), (e) => e.code === 'PLUGIN_MANAGER_FAILED' && /bundle 被宿主占用/.test(e.message) && e.application === 'failed' && e.managerError.code === 'bundle-in-use' && e.kind === 'plugin-manager')
  assert.equal(p.hasPkg('@capyclaw/fake'), true, 'failed 时包仍在')
  await assert.rejects(() => createUrlBackend({ profileDir: p.profileDir, pluginManager: makePluginManager(p, { remove: async () => ({ application: 'cancelled' }) }), log: quiet }).uninstall(app(), { package: '@capyclaw/fake' }), (e) => e.code === 'PLUGIN_MANAGER_FAILED' && e.application === 'cancelled')
  await assert.rejects(() => createUrlBackend({ profileDir: p.profileDir, pluginManager: makePluginManager(p, { remove: async () => { throw new Error('释放锁失败') } }), log: quiet }).uninstall(app(), { package: '@capyclaw/fake' }), (e) => e.code === 'PLUGIN_MANAGER_FAILED' && /宿主插件管理器卸载失败：释放锁失败/.test(e.message))

  /* 声称 applied 但包仍在 → VERIFY_FAILED */
  await assert.rejects(() => createUrlBackend({ profileDir: p.profileDir, pluginManager: makePluginManager(p, { remove: async () => ({ application: 'applied' }) }), log: quiet }).uninstall(app(), { package: '@capyclaw/fake' }), (e) => e.code === 'VERIFY_FAILED' && e.verify.ok === false && e.application === 'applied' && /仍在 node_modules/.test(e.message))
  assert.equal(spawnCalls, 0, '全程未回退/调用 CLI')
  p.removePkg('@capyclaw/fake')
})

test('⑰ link: 本地开发包优先于 pluginManager：有 manager 也走本地链接卸载（不调用 removeBundle）且 store 预览 hotApply=false', async (t) => {
  const p = makeProfile({ bundles: ['@deepseek-ai/dsh-base', '@capyclaw/fake'] }); t.after(p.clean)
  const target = path.join(p.root, 'local-target'); mkdirSync(target, { recursive: true })
  writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: '@capyclaw/fake', version: '1.0.0' }))
  const pj = p.pkg(); pj.dependencies['@capyclaw/fake'] = `link:${target}`
  writeFileSync(path.join(p.profileDir, 'package.json'), JSON.stringify(pj, null, 2))
  const linkPath = path.join(p.profileDir, 'node_modules', '@capyclaw', 'fake')
  mkdirSync(path.dirname(linkPath), { recursive: true }); symlinkSync(target, linkPath, 'junction')
  const manager = makePluginManager(p)
  let spawnCalls = 0
  const backend = createUrlBackend({ profileDir: p.profileDir, spawn: () => { spawnCalls++; throw new Error('不应调用 spawn') }, pluginManager: manager, log: quiet })
  const store = hotStore(p, manager, [app()])
  const up = await store.uninstallPreview('fake')
  assert.equal(up.hotApply, false, 'link 包即使后端有 manager 也不算热卸载')
  const rec = await backend.uninstall(app(), { package: '@capyclaw/fake' })
  assert.equal(rec.localLink, true); assert.equal(rec.command, 'local-link remove @capyclaw/fake')
  assert.equal(rec.needsRestart, true); assert.equal(rec.hotEffectConfirmed, false); assert.equal(rec.restartReason, 'linked-package')
  assert.equal(manager.calls.removeBundle.length, 0, '不调用 pluginManager.removeBundle')
  assert.equal(spawnCalls, 0, '不调用 CLI')
  assert.equal(existsSync(linkPath), false); assert.equal(existsSync(path.join(target, 'package.json')), true, '目标目录不动')
})

test('⑱ store + pluginManager：installPreview/uninstallPreview hotApply；install/uninstall 回执透传热生效（hotEffectConfirmed/needsRestart/restartReason）', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const manager = makePluginManager(p)
  const store = hotStore(p, manager, [app({ downloads: 5, views: 2 })])
  const ip = await store.installPreview('fake')
  assert.equal(ip.hotApply, true); assert.equal(ip.installable, true)
  const { app: installed, record } = await store.install('fake')
  assert.equal(installed.installState, 'enabled')
  assert.equal(record.application, 'applied'); assert.equal(record.needsRestart, false); assert.equal(record.hotEffectConfirmed, true); assert.equal(record.restartReason, null)
  const up = await store.uninstallPreview('fake')
  assert.equal(up.hotApply, true); assert.equal(up.needsRestart, undefined)
  assert.equal(up.needsRestartNote, '支持 HMR 热重载时立即生效；否则重启 DSH 后生效')
  const un = await store.uninstall('fake')
  assert.equal(un.application, 'applied'); assert.equal(un.needsRestart, false); assert.equal(un.hotEffectConfirmed, true); assert.equal(un.restartReason, null)
  assert.equal(un.needsRestartNote, undefined)
  assert.equal(manager.calls.installBundle.length, 1); assert.deepEqual(manager.calls.removeBundle, ['@capyclaw/fake'])
})

test('⑲ HTTP：注入 pluginManager → /api/status hotApply + capabilities；/api/install、/api/uninstall 透传 applied 热生效且不调用 CLI', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const manager = makePluginManager(p)
  const http = await hotWorkbench(t, p, manager)
  const status = await http.get('/api/status')
  assert.equal(status.hotApply, true)
  assert.deepEqual(status.capabilities, ['installNormalize', 'diagnostics', 'ops', 'catalogSchema', 'permissions', 'hotApply'], '原有能力项不变，仅在接入时追加 hotApply')
  const ip = await http.get('/api/install-preview?id=fake')
  assert.equal(ip.hotApply, true); assert.equal(ip.installable, true)
  const installed = await http.post('/api/install', { id: 'fake' })
  assert.equal(installed.status, 200)
  assert.equal(installed.body.needsRestart, false); assert.equal(installed.body.hotEffectConfirmed, true); assert.equal(installed.body.restartReason, null)
  assert.equal(installed.body.record.application, 'applied')
  assert.equal(installed.body.record.command, `plugin-manager install ${TGZ('fake', '1.0.0')}`)
  assert.equal(installed.body.app.installed, true); assert.equal(installed.body.app.installState, 'enabled')
  assert.equal(manager.calls.installBundle.length, 1)
  assert.deepEqual(manager.calls.installBundle[0], { spec: TGZ('fake', '1.0.0'), options: { enabled: true, expected: { name: '@capyclaw/fake', version: '1.0.0' } } })
  const up = await http.get('/api/uninstall-preview?id=fake')
  assert.equal(up.hotApply, true); assert.equal(up.needsRestart, undefined)
  assert.equal(up.needsRestartNote, '支持 HMR 热重载时立即生效；否则重启 DSH 后生效')
  const removed = await http.post('/api/uninstall', { id: 'fake', purgeData: false })
  assert.equal(removed.status, 200)
  assert.equal(removed.body.needsRestart, false); assert.equal(removed.body.hotEffectConfirmed, true); assert.equal(removed.body.restartReason, null)
  assert.equal(removed.body.application, 'applied'); assert.equal(removed.body.command, 'plugin-manager remove @capyclaw/fake')
  assert.deepEqual(manager.calls.removeBundle, ['@capyclaw/fake'])
  assert.equal(http.spawnCalls, 0, '热应用路径全程不调用 CLI spawn')
  assert.equal(p.hasPkg('@capyclaw/fake'), false)
})

test('⑳ HTTP：pluginManager restart-required → 安装/卸载响应 needsRestart:true、hotEffectConfirmed:false、restartReason 透传', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const manager = makePluginManager(p, {
    install: async (spec, options) => {
      seedInstalled(p, options.expected.name, spec, options.expected.version)
      return { application: 'restart-required', restartReason: 'host-module-reload-required', warnings: ['宿主将在重启后加载'] }
    },
    remove: async (name) => {
      p.removePkg(name)
      const pj = p.pkg(); delete pj.dependencies[name]
      pj.dsh.profile.bundles = pj.dsh.profile.bundles.filter((b) => b !== name)
      writeFileSync(path.join(p.profileDir, 'package.json'), JSON.stringify(pj, null, 2))
      return { application: 'restart-required', restartReason: 'restart-after-remove' }
    },
  })
  const http = await hotWorkbench(t, p, manager)
  const installed = await http.post('/api/install', { id: 'fake' })
  assert.equal(installed.status, 200)
  assert.equal(installed.body.needsRestart, true); assert.equal(installed.body.hotEffectConfirmed, false); assert.equal(installed.body.restartReason, 'host-module-reload-required')
  assert.equal(installed.body.record.application, 'restart-required'); assert.deepEqual(installed.body.record.warnings, ['宿主将在重启后加载'])
  const removed = await http.post('/api/uninstall', { id: 'fake', purgeData: false })
  assert.equal(removed.status, 200)
  assert.equal(removed.body.needsRestart, true); assert.equal(removed.body.hotEffectConfirmed, false); assert.equal(removed.body.restartReason, 'restart-after-remove')
  assert.equal(removed.body.application, 'restart-required')
  assert.equal(http.spawnCalls, 0)
})
