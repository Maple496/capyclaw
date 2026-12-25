/** 安装/卸载规范化：
 *  - DSH 诊断分类器（用 DSH 0.3.0-rc.x 真实文案快照）→ 稳定错误码 + retryable + remedy + restored
 *  - 并发互斥：同一 app 进行中 → OP_IN_PROGRESS；不同 app 串行；inflightOps 暴露阶段
 *  - broken / disabled 可重装（broken 先清残留再装；disabled 直接重新启用），enabled 仍 ALREADY_INSTALLED
 *  - 本地 link: 安装卸载：不走 pnpm/CLI，直接摘声明 + 删 junction，不删目标目录
 *  - 失败后一致性：命令退出 0 但三处不齐 → VERIFY_FAILED 且自动回滚；DSH 已 restored 时不重复回滚
 *  - HTTP：诊断字段下发、状态码映射、/api/ops */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { classifyCliFailure, describeCliFailure } from '../lib/cli-diagnostics.mjs'
import { createUrlBackend, createRegistry, verifyRemoved } from '../lib/sources.mjs'
import { createStore } from '../lib/store.mjs'
import { createStoreWorkbench } from '../lib/workbench.mjs'
import { createServiceHost } from '@capyclaw/service-host/src'
import { createToolHost } from '@capyclaw/tool-host/src'
import { makeProfile, makeDshCli, makeFetch, fakeSource, urlApp, quiet, TGZ } from './helpers.mjs'

const HEAD_OK = makeFetch()
const app = (over = {}) => urlApp('fake', over)

/* ---------- 分类器（快照取自 DSH 0.3.0-rc.x 的真实输出） ---------- */
test('分类器：版本不兼容 → INCOMPATIBLE_DSH，不可重试，remedy 带 allow-version 原命令，restored=true', () => {
  const r = classifyCliFailure({
    exitCode: 1,
    stderr: 'dsh: installation rejected: Plugin @capyclaw/mail-suite@0.1.3 is incompatible with dsh 0.2.2-rc.1: requirements {"engines.dsh":"^0.3.0-rc.1"}. Running it may cause crashes or data loss.\ndsh: to accept the risk, run: dsh plugin --profile web allow-version @capyclaw/mail-suite@0.1.3 --dsh-version 0.2.2-rc.1 --accept-risk\ndsh: restored package.json, pnpm-lock.yaml, and node_modules.\ndsh: plugin command failed; diagnostics: /root/.dsh/profiles/web/.plugin-manager/logs/operation-dr4wHc/pnpm.log\n',
  })
  assert.equal(r.code, 'INCOMPATIBLE_DSH')
  assert.equal(r.kind, 'incompatible')
  assert.equal(r.retryable, false)
  assert.equal(r.restored, true)
  assert.match(r.remedy, /dsh plugin --profile web allow-version @capyclaw\/mail-suite@0\.1\.3 --dsh-version 0\.2\.2-rc\.1 --accept-risk/)
  assert.equal(r.diagnosticsLog, '/root/.dsh/profiles/web/.plugin-manager/logs/operation-dr4wHc/pnpm.log')
  assert.equal(r.exitCode, 1)
})

test('分类器：无 allow-version 提示的版本拒绝也归 INCOMPATIBLE_DSH；bundle 激活被拒 → BUNDLE_REJECTED', () => {
  assert.equal(classifyCliFailure({ stderr: 'dsh: installation rejected: Plugin x@1.0.0 is incompatible with dsh 0.3.0' }).code, 'INCOMPATIBLE_DSH')
  assert.equal(classifyCliFailure({ stderr: 'dsh: bundle activation rejected: @capyclaw/x-workbench requires capability os.web@^1 but it is not available' }).code, 'BUNDLE_REJECTED')
  assert.equal(classifyCliFailure({ stderr: 'AbiError: [E_CAP_MISSING] 插件 gateway 需要的能力不可用：os.web@^1' }).code, 'BUNDLE_REJECTED')
})

test('分类器：process still running → PROFILE_BUSY；EPERM/package.json.lock/EBUSY → PROFILE_LOCKED；都可重试', () => {
  const busy = classifyCliFailure({ stderr: 'dsh: plugin command failed: process 320096 (pnpm add) still running; diagnostics: /x/.plugin-manager/logs/operation-a/pnpm.log' })
  assert.equal(busy.code, 'PROFILE_BUSY'); assert.equal(busy.retryable, true); assert.match(busy.remedy, /等它结束/)
  for (const s of [
    `EPERM: operation not permitted, open '${path.join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json.lock')}'`,
    'EBUSY: resource busy or locked, rmdir',
    "EPERM: operation not permitted, unlink 'C:\\...\\node_modules\\@capyclaw\\demo-suite\\package.json'",
  ]) {
    const r = classifyCliFailure({ stderr: s })
    assert.equal(r.code, 'PROFILE_LOCKED', s.slice(0, 30)); assert.equal(r.retryable, true)
  }
})

test('分类器：integrity → INTEGRITY_MISMATCH（不可重试）；404/网络 → TARBALL_UNREACHABLE（可重试）；其它 → PNPM_FAILED；exit 0 兜底', () => {
  const bad = classifyCliFailure({ stderr: 'ERR_PNPM_TARBALL_INTEGRITY  Package "x" does not match the integrity from lockfile' })
  assert.equal(bad.code, 'INTEGRITY_MISMATCH'); assert.equal(bad.retryable, false)
  for (const s of ['ERR_PNPM_FETCH_404  GET https://capyclaw.com/packages/capyclaw/x.tgz: Not Found - 404', 'FetchError: request to https://x failed, reason: ECONNRESET', 'ERR_PNPM_FETCH_TIMEOUT', 'getaddrinfo ENOTFOUND registry.npmjs.org']) {
    const r = classifyCliFailure({ stderr: s })
    assert.equal(r.code, 'TARBALL_UNREACHABLE', s.slice(0, 30)); assert.equal(r.retryable, true)
  }
  const other = classifyCliFailure({ stderr: 'ERR_PNPM_PEER_DEPENDENCY_RESOLVED  Issues with peer dependencies' })
  assert.equal(other.code, 'PNPM_FAILED'); assert.equal(other.retryable, false); assert.match(other.remedy, /重启 DSH/)
  /* exit 0 且无错误文案 → 仍给 PNPM_FAILED（兜底），detail 为空 */
  assert.equal(classifyCliFailure({ stdout: 'Done', exitCode: 0 }).code, 'PNPM_FAILED')
  assert.equal(describeCliFailure(Object.assign(new Error('x'), { exitCode: 3, stderr: 'boom' })).exitCode, 3)
})

/* ---------- 并发互斥 ---------- */
test('互斥：同一 app 安装进行中再点 → OP_IN_PROGRESS（带 op/phase）；不同 app 串行；inflightOps 暴露阶段；完成后清空', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  let release
  const gate = new Promise((r) => { release = r })
  const inner = makeDshCli(p)
  const calls = []
  let addCount = 0
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    const line = args.map(String).join(' ')
    if (/\badd\b/.test(line)) {
      addCount++
      if (addCount === 1) {
        /* 第一个 add 等 gate 放行后才真正执行并回调 close */
        return {
          stdout: { on() {} }, stderr: { on() {} }, kill() {},
          on(ev, fn) { if (ev === 'close') { gate.then(() => { const real = inner.spawn(cmd, args, opts); real.on('close', fn) }) } return this },
        }
      }
    }
    return inner.spawn(cmd, args, opts)
  }
  const cli = { spawn, calls }
  const store = storeAt(p, [app(), urlApp('other')], cli)
  const first = store.install('fake')
  await new Promise((r) => setTimeout(r, 20))
  const ops = store.inflightOps()
  assert.equal(ops.length, 1); assert.equal(ops[0].id, 'fake'); assert.equal(ops[0].op, 'install'); assert.equal(typeof ops[0].elapsedMs, 'number')
  await assert.rejects(() => store.install('fake'), (e) => e.code === 'OP_IN_PROGRESS' && e.op === 'install' && /安装正在进行中/.test(e.message))
  await assert.rejects(() => store.uninstall('fake'), (e) => e.code === 'NOT_INSTALLED', '尚未装完：按 profile 事实判定，不进互斥')
  /* 第二个 app 排队，不并发：此时第二个 add 还没开始 */
  const second = store.install('other')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(cli.calls.filter((c) => c.args.join(' ').includes('add')).length, 1, '第二个 add 在排队')
  release()
  const [r1, r2] = await Promise.all([first, second])
  assert.equal(r1.app.installState, 'enabled'); assert.equal(r2.app.installState, 'enabled')
  assert.equal(cli.calls.filter((c) => c.args.join(' ').includes('add')).length, 2)
  assert.deepEqual(store.inflightOps(), [])
})

/* ---------- broken 可重装 ---------- */
test('broken 可重装：bundle 在启用列表但包丢失 → 重新安装（先 remove 清残留再 add，record.reinstalled）；enabled 仍 ALREADY_INSTALLED', async (t) => {
  /* broken = bundle 在 dsh.profile.bundles、node_modules 无包、dependencies 无条目：先让 add 正常装一次，再把包与 dependencies 条目删掉留 bundles。 */
  const p = makeProfile({ bundles: ['@deepseek-ai/dsh-base'] }); t.after(p.clean)
  const cli = makeDshCli(p)
  const store = storeAt(p, [app()], cli)
  await store.install('fake')
  p.removePkg('@capyclaw/fake')
  const pkg0 = p.pkg(); delete pkg0.dependencies['@capyclaw/fake']; writeFileSyncPkg(p, pkg0)
  assert.equal((await store.getApp('fake')).installState, 'broken')
  cli.calls.length = 0
  const { app: a, record } = await store.install('fake')
  assert.equal(a.installState, 'enabled')
  assert.equal(record.reinstalled, true)
  const kinds = cli.calls.map((c) => /(?:^|\s)(add|remove)\s/.exec(c.args.join(' '))?.[1])
  assert.deepEqual(kinds, ['remove', 'add'], '先清残留再装')
  /* enabled：再装 → ALREADY_INSTALLED */
  await assert.rejects(() => store.install('fake'), (e) => e.code === 'ALREADY_INSTALLED' && /enabled/.test(e.message))
})

test('disabled 可重装（重新启用）：包在 node_modules 但未启用 → installPreview 可装、install 走正常 add 并恢复 enabled；reinstalled:true', async (t) => {
  const q = makeProfile(); t.after(q.clean)
  q.putPkg('@capyclaw/fake', { version: '1.0.0' })
  const cli = makeDshCli(q)
  const s2 = storeAt(q, [app()], cli)
  assert.equal((await s2.getApp('fake')).installState, 'disabled')
  const pv = await s2.installPreview('fake')
  assert.equal(pv.installable, true, 'disabled 可安装（重新启用）'); assert.equal(pv.code, null)
  const { app: a, record } = await s2.install('fake')
  assert.equal(a.installState, 'enabled'); assert.equal(record.reinstalled, true)
  const kinds = cli.calls.map((c) => /(?:^|\s)(add|remove)\s/.exec(c.args.join(' '))?.[1])
  assert.deepEqual(kinds, ['add'], 'disabled 直接 add 重新启用，不用先 remove')
  await assert.rejects(() => s2.install('fake'), (e) => e.code === 'ALREADY_INSTALLED')
})

/* ---------- 本地 link: 安装的卸载（不走 pnpm，直接摘声明 + 删 junction） ---------- */
test('uninstall：dependencies 为 link: 的本地安装 → 本地链接卸载，不调 dsh CLI，删声明 + junction，verifyRemoved 通过', async (t) => {
  const p = makeProfile({ bundles: ['@deepseek-ai/dsh-base', '@capyclaw/fake'] }); t.after(p.clean)
  /* 在 node_modules 里放一个指向别处的 junction（指向 local-target，dependencies 里的 link: 也指向它） */
  const target = path.join(p.root, 'local-target'); mkdirSync(target, { recursive: true }); writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: '@capyclaw/fake', version: '1.0.0' }))
  const pkg0 = p.pkg(); pkg0.dependencies['@capyclaw/fake'] = `link:${target}`; writeFileSync(path.join(p.profileDir, 'package.json'), JSON.stringify(pkg0, null, 2))
  const linkPath = path.join(p.profileDir, 'node_modules', '@capyclaw', 'fake'); mkdirSync(path.dirname(linkPath), { recursive: true }); symlinkSync(target, linkPath, 'junction')
  const cli = makeDshCli(p)
  const backend = createUrlBackend({ profileDir: p.profileDir, spawn: cli.spawn, dshBin: 'dsh', log: quiet })
  const rec = await backend.uninstall(app(), { package: '@capyclaw/fake' })
  assert.equal(cli.calls.length, 0, 'link 卸载不调 dsh CLI')
  assert.equal(rec.localLink, true); assert.equal(rec.command, 'local-link remove @capyclaw/fake')
  const pkg = p.pkg()
  assert.equal(pkg.dependencies['@capyclaw/fake'], undefined); assert.equal(pkg.dsh.profile.bundles.includes('@capyclaw/fake'), false)
  assert.equal(existsSync(linkPath), false, 'junction 已删')
  assert.equal(existsSync(path.join(target, 'package.json')), true, '目标目录不动')
  assert.equal((await verifyRemoved('@capyclaw/fake', { profileDir: p.profileDir })).ok, true)
})

/* ---------- 失败后一致性 / 自动回滚 ---------- */
test('失败后一致性：命令退出 0 但只写了一半 → VERIFY_FAILED 且自动 remove 回滚；rollback.ok=true', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  /* add 退出 0 但只写 dependencies、不写 bundles、不落 node_modules（模拟 DSH restored package.json 但 node_modules 没装上的镜像情形） */
  let calls = 0
  const spawn = (cmd, args, opts) => {
    calls++
    const line = args.map(String).join(' ')
    const child = { stdout: { on() {} }, stderr: { on() {} }, on(ev, fn) { (child[`_${ev}`] ||= []).push(fn); return child }, kill() {} }
    queueMicrotask(() => {
      if (/\badd\b/.test(line)) {
        const pkg = p.pkg(); pkg.dependencies['@capyclaw/fake'] = TGZ('fake', '1.0.0'); p.setBundles(pkg.dsh.profile.bundles)
        writeFileSyncPkg(p, pkg)
        for (const fn of child._close || []) fn(0)
      } else if (/\bremove\b/.test(line)) {
        const pkg = p.pkg(); delete pkg.dependencies['@capyclaw/fake']; writeFileSyncPkg(p, pkg)
        for (const fn of child._close || []) fn(0)
      } else for (const fn of child._close || []) fn(1)
    })
    return child
  }
  const backend = createUrlBackend({ profileDir: p.profileDir, spawn, dshBin: 'dsh', log: quiet })
  await assert.rejects(() => backend.install(app(), { fetchImpl: HEAD_OK }), (e) => e.code === 'VERIFY_FAILED' && e.rollback?.ok === true && /已自动回滚/.test(e.message) && e.consistency.problems.length > 0)
  assert.equal(p.pkg().dependencies['@capyclaw/fake'], undefined, '回滚后 dependencies 干净')
  assert.equal(calls, 2, 'add + 回滚 remove')
})

test('失败后一致性：DSH 自己已 restored（restored=true）→ 不再重复回滚；未 restored 的半成品 → 自动 remove', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const restored = () => ({ stdout: { on() {} }, stderr: { on(_e, fn) { fn(Buffer.from('dsh: installation rejected: incompatible with dsh\ndsh: restored package.json, pnpm-lock.yaml, and node_modules.\n')) } }, on(ev, fn) { if (ev === 'close') queueMicrotask(() => fn(1)); return this }, kill() {} })
  await assert.rejects(() => createUrlBackend({ profileDir: p.profileDir, spawn: restored, log: quiet }).install(app(), { fetchImpl: HEAD_OK }), (e) => e.restored === true && e.consistency.rollback === null && e.consistency.problems.length === 0)
  /* 半成品且 DSH 没说 restored：退出非 0 → 自动 remove 收尾 */
  let removed = 0
  const half = (line) => ({
    stdout: { on() {} },
    stderr: { on(_e, fn) { if (!/\bremove\b/.test(line)) fn(Buffer.from('EPERM: operation not permitted, unlink x')) } },
    on(ev, fn) { if (ev === 'close') queueMicrotask(() => fn(/\bremove\b/.test(line) ? 0 : 1)); return this }, kill() {},
  })
  const spawnHalf = (cmd, args, opts) => {
    const line = args.map(String).join(' ')
    if (/\bremove\b/.test(line)) { removed++; const pkg = p.pkg(); delete pkg.dependencies['@capyclaw/fake']; p.setBundles(pkg.dsh.profile.bundles); writeFileSyncPkg(p, pkg) }
    else { const pkg = p.pkg(); pkg.dependencies['@capyclaw/fake'] = TGZ('fake', '1.0.0'); writeFileSyncPkg(p, pkg) }
    return half(line)
  }
  await assert.rejects(() => createUrlBackend({ profileDir: p.profileDir, spawn: spawnHalf, log: quiet }).install(app(), { fetchImpl: HEAD_OK }), (e) => e.code === 'PROFILE_LOCKED' && e.retryable === true && e.consistency.rollback?.ok === true)
  assert.equal(removed, 1)
})

/* ---------- HTTP ---------- */
test('HTTP：失败响应带诊断字段（code/retryable/remedy/restored/stderrTail）；状态码 OP_IN_PROGRESS 409、PROFILE_LOCKED 423、INCOMPATIBLE_DSH 409；GET /api/ops', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const hostDir = mkdtempSync(path.join(tmpdir(), 'app-store-ops-'))
  const catalogPath = path.join(hostDir, 'catalog.json')
  writeFileSync(catalogPath, JSON.stringify({ source: { id: 't' }, apps: [app()] }))
  const locked = () => ({ stdout: { on() {} }, stderr: { on(_e, fn) { fn(Buffer.from("EPERM: operation not permitted, open 'C:\\x\\package.json.lock'\n")) } }, on(ev, fn) { if (ev === 'close') queueMicrotask(() => fn(1)); return this }, kill() {} })
  const wb = createStoreWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), spawn: locked, config: { statePath: path.join(hostDir, 's.json'), catalogUrl: false, catalogPath, repoRoot: hostDir, profileDir: p.profileDir, fetchImpl: HEAD_OK, log: quiet } })
  const l = await wb.app.listen({ port: 0, hostDir })
  t.after(async () => { await wb.close() })
  const post = (p2, payload) => fetch(l.url + p2, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
  const ops0 = await (await fetch(l.url + '/api/ops')).json()
  assert.deepEqual(ops0, { ok: true, ops: [] })
  const r = await post('/api/install', { id: 'fake' })
  assert.equal(r.status, 423)
  const j = await r.json()
  assert.equal(j.ok, false); assert.equal(j.code, 'PROFILE_LOCKED'); assert.equal(j.retryable, true); assert.match(j.remedy, /稍等几秒/)
  assert.match(j.stderrTail, /EPERM/)
  assert.equal(j.exitCode, 1)
  const r2 = await post('/api/install', { id: 'nope' })
  assert.equal(r2.status, 404)
  /* 不可重试的版本类 → 409 */
  const incompatible = () => ({ stdout: { on() {} }, stderr: { on(_e, fn) { fn(Buffer.from('dsh: installation rejected: Plugin a@1 is incompatible with dsh 0.2\n')) } }, on(ev, fn) { if (ev === 'close') queueMicrotask(() => fn(1)); return this }, kill() {} })
  const wb2 = createStoreWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), spawn: incompatible, config: { statePath: path.join(hostDir, 's2.json'), catalogUrl: false, catalogPath, repoRoot: hostDir, profileDir: p.profileDir, fetchImpl: HEAD_OK, log: quiet } })
  const hostB = path.join(hostDir, 'b'); mkdirSync(hostB, { recursive: true })
  const l2 = await wb2.app.listen({ port: 0, hostDir: hostB })
  t.after(async () => { await wb2.close() })
  const r3 = await fetch(l2.url + '/api/install', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'fake' }) })
  assert.equal(r3.status, 409)
  assert.equal((await r3.json()).code, 'INCOMPATIBLE_DSH')
})

function writeFileSyncPkg(p, pkg) {
  writeFileSync(path.join(p.profileDir, 'package.json'), JSON.stringify(pkg, null, 2))
}

function storeAt(p, apps, cli, extra = {}) {
  const sources = createRegistry(); sources.register(fakeSource(apps))
  const backends = createRegistry(); backends.register(createUrlBackend({ profileDir: p.profileDir, spawn: cli.spawn, dshBin: 'dsh', log: quiet }))
  return createStore({ sources, backends, profileDir: p.profileDir, statePath: path.join(p.root, 'state.json'), fetchImpl: HEAD_OK, log: quiet, ...extra })
}
