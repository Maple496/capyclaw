/**
 * 脚手架契约（2026-12-07）：`node tooling/build/app-scaffold.mjs` 生成的新 app 必须「开箱可过标准」。
 *
 * 这条测试守的不是某段代码，而是「新增 app 不需要改底座」这条承诺。所以它不看模板长什么样，
 * 只看生成物在真实流水线里的表现：
 *   1. 过 app 标准闸（R1–R10）——与仓库里其它 app 同一道闸、同一份实现；
 *   2. 套件清单能组合，cordis.patch.yml 与组合器输出逐字节一致（不手改、不漂移）；
 *   3. 能拼装成自包含产物，拷到仓库外仍能启动并响应（独立性）；
 *   4. 入口插件经**真实内核**（foundation kernel + workbench@1 适配器）装上全部的面：
 *      工具面、路由卡、HTTP 面、内核呈现面（embed.js / visibility.js），并能干净释放（接入稳定）；
 *   5. 闸不是摆设：表面入口退回 rawPlugin 必须被拦；撞车必须在写盘前拦住。
 *
 * 探针 app 必须落在 layers/l3-suites/ 下（发现、闸、拼装器都按这个位置认 app），所以本文件会
 * 短暂改动这个共享目录：无论成败都清理；发现同名目录不是自己生成的，拒绝运行而不是覆盖。
 * 跑法：node --test --test-isolation=none scripts/test/app-scaffold.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { createDshHost, createKernel } from '@capyclaw/foundation/runtime'
import { createServiceHost } from '@capyclaw/service-host/src'
import { loadSuiteManifest, validateSuiteManifest } from '@capyclaw/suite-kit'
import { createToolHost } from '@capyclaw/tool-host/src'

import { APPS } from '../../tooling/build/apps.mjs'
import { DEFAULT_OUT_ROOT, renderApp, runCli, scaffoldApp } from '../../tooling/build/app-scaffold.mjs'
import { REPO_ROOT } from '../../tooling/build/base.mjs'
import { checkApps } from '../../tooling/build/check-app-standard.mjs'
import { composeSuiteDir } from '../../tooling/build/compose-suite.mjs'
import { assembleSuiteDir, checkSuiteDir } from '../../tooling/build/lib/app-assemble.mjs'
import { createFakeDsh, pollUntil, startDispatch } from '../../tooling/build/lib/workbench-probe.mjs'

const PROBE = Object.freeze({
  id: 'scaffold-probe',
  title: '脚手架探针',
  toolPrefix: 'scaffoldprobe_',
  skill: 'scaffold-probe',
  mountPath: '/capyclaw/scaffold-probe',
})
const PROBE_ARGS = { ...PROBE, out: DEFAULT_OUT_ROOT }
const PROBE_DIR = path.join(DEFAULT_OUT_ROOT, PROBE.id)
const PROBE_OUT = path.join(REPO_ROOT, 'artifacts', 'suites', PROBE.id)
const WORKBENCH_PKG = `@capyclaw/${PROBE.id}-workbench`
const TOOL = `${PROBE.toolPrefix}ping`
/** 底座里随产物走的包：拼装器按 base 名字展开，产物必须自带。 */
const BASE_IN_ARTIFACT = ['@capyclaw/foundation', '@capyclaw/plugin-kit', '@capyclaw/service-host', '@capyclaw/suite-kit', '@capyclaw/tool-host']

const noop = () => undefined
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const state = { copy: null, servers: [], tmp: [] }

function remove(target) {
  if (!fs.existsSync(target)) return
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
}

/** 无论成败都把共享目录恢复原样：探针源码、探针产物、临时拷贝、起过的服务。 */
function cleanup() {
  for (const server of state.servers.splice(0)) {
    if (server.listening) server.close()
  }
  remove(PROBE_DIR)
  remove(PROBE_OUT)
  for (const dir of state.tmp.splice(0)) remove(dir)
}

function assertProbeIsOurs() {
  if (!fs.existsSync(PROBE_DIR)) return
  let title = null
  try {
    title = readJson(path.join(PROBE_DIR, 'capyclaw.app.json')).title
  } catch {
    /* 读不到声明 = 不是本测试生成的目录，按「不是我们的」处理 */
  }
  if (title !== PROBE.title) {
    throw new Error(`${PROBE_DIR} 已存在且不是脚手架探针（title=${title ?? '无声明'}）。本测试会重建该目录，请先改名或移走它。`)
  }
}

after(cleanup)
process.on('exit', () => {
  try {
    cleanup()
  } catch {
    /* 退出时清理失败不改变测试结论；下一次运行开头的 assertProbeIsOurs 会把残留认出来 */
  }
})

try {
  assertProbeIsOurs()
  scaffoldApp(PROBE_ARGS, { apps: APPS, force: true })
} catch (error) {
  cleanup()
  throw error
}

/** 重新加载注册表（query 绕过模块缓存）：探针声明已在盘上，发现逻辑应当扫到它。 */
async function freshApps() {
  const url = pathToFileURL(path.join(REPO_ROOT, 'tooling', 'build', 'apps.mjs')).href
  return (await import(`${url}?probe=${Date.now()}`)).APPS
}

/* 内核起法（假 DSH 宿主 + 分发服务器 + 轮询）与 tooling/build/check-workbench-conformance.mjs 共用一份：
   工作台真实入口的挂载自检不能只在脚手架测试里会起内核。 */
const fakeDsh = createFakeDsh

/** MCP Streamable HTTP 既可能回 JSON，也可能回 SSE（若干 data: 行）：都取最后一条消息。 */
async function rpcJson(response) {
  const text = await response.text()
  if (text.trimStart().startsWith('{')) return JSON.parse(text)
  const last = text.split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .pop()
  assert.ok(last, `MCP 响应里没有 JSON-RPC 消息：${text.slice(0, 200)}`)
  return JSON.parse(last)
}

/** 沙箱可能禁止带管道的子进程（EPERM）：那时退回 inherit，只看退出码。 */
function runNode(args, cwd) {
  const piped = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 120_000 })
  if (piped.error?.code !== 'EPERM') return piped
  return spawnSync(process.execPath, args, { cwd, stdio: 'inherit', windowsHide: true, timeout: 120_000 })
}

async function waitFor(ready, what, timeoutMs = 8000) {
  assert.ok(await pollUntil(ready, timeoutMs), what)
}

test('生成：一次给出声明、清单、入口、路由卡、UI、测试全套文件', () => {
  const files = renderApp(PROBE_ARGS)
  const names = files.map((entry) => entry.file)
  assert.equal(new Set(names).size, names.length, '生成的文件路径不重复')
  for (const must of [
    'capyclaw.app.json', 'dsh-suite.json', 'package.json', 'cordis.patch.yml',
    'workbench/package.json', 'workbench/plugin.mjs', 'workbench/lib/host.mjs',
    'workbench/lib/workbench.mjs', 'workbench/lib/tools.mjs', 'workbench/lib/routing.mjs',
    'workbench/ui/index.html', 'workbench/test/workbench.test.mjs',
    `skill/skills/${PROBE.skill}/SKILL.md`, 'README.md',
  ]) {
    assert.ok(names.includes(must), `缺 ${must}`)
  }
  for (const entry of files) {
    assert.ok(entry.text.trim().length > 0, `${entry.file} 是空文件`)
    assert.ok(entry.text.endsWith('\n'), `${entry.file} 末尾缺换行`)
  }
  const entry = files.find((file) => file.file === 'workbench/plugin.mjs').text
  assert.doesNotMatch(entry, /rawPlugin\(/, '表面入口不得直连 ctx')
  assert.match(entry, /workbench\(\{/, '表面入口必须走内核标准接口 workbench@1')
  /* 生成即带标准会话写闸：宿主 spec 声明 bindSessionMode，由 suite-kit 在工具注册到 DSH 之前
   * 接上 plugin-kit 的标准实现（而不是让新套件自己再写一份写闸）。 */
  const host = files.find((file) => file.file === 'workbench/lib/host.mjs').text
  assert.match(host, /bindSessionMode:\s*true/, '生成的宿主必须接标准会话写闸（spec.bindSessionMode）')
  assert.doesNotMatch(host, /claimSessionMode|SESSION_MODE_LOCKED/, '宿主不得自带写闸实现，只经 suite-kit 钩子接线')

  /* 安装侧只认带 dsh.bundle.patch 的包：套件外壳必须声明，成员包必须不声明。
   * 缺这一项时 DSH 不会把套件当 profile 层加载——装进去也看不见（静默失效）。 */
  const suitePkg = JSON.parse(files.find((file) => file.file === 'package.json').text)
  assert.equal(suitePkg.dsh?.bundle?.patch, './cordis.patch.yml', '套件外壳必须声明 dsh.bundle.patch')
  assert.equal(suitePkg.dsh?.suite, './dsh-suite.json', '套件外壳必须声明 dsh.suite')
  const workbenchPkg = JSON.parse(files.find((file) => file.file === 'workbench/package.json').text)
  assert.equal(workbenchPkg.dsh?.member, true, '工作台是成员包（dsh.member）')
  assert.equal(workbenchPkg.dsh?.bundle, undefined, '成员包不得声明 dsh.bundle.patch')
})

test('发现：声明放进 app 目录就被扫到，身份只来自目录名', async () => {
  const declared = readJson(path.join(PROBE_DIR, 'capyclaw.app.json'))
  assert.equal(declared.id, undefined, 'id 不手写（只来自目录名）')
  const probe = (await freshApps()).find((app) => app.id === PROBE.id)
  assert.ok(probe, '注册表里没有探针')
  assert.equal(probe.kind, 'direct')
  assert.equal(probe.title, PROBE.title)
  assert.equal(probe.surface, WORKBENCH_PKG)
  assert.equal(path.resolve(REPO_ROOT, probe.dir), PROBE_DIR)
})

test('闸：生成的 app 与其它 app 过同一道闸（R1–R10），0 问题', async () => {
  const verdict = checkApps({ apps: await freshApps() })
  assert.deepEqual(verdict.issues, [], '标准闸报了问题')
  assert.equal(verdict.ok, true)
  assert.equal(verdict.count, APPS.length + 1)
})

test('清单：base 只写名字、能力闭合，cordis.patch.yml 与组合器输出逐字节一致', () => {
  const raw = readJson(path.join(PROBE_DIR, 'dsh-suite.json'))
  assert.deepEqual([...raw.base].sort(), ['@capyclaw/service-host', '@capyclaw/tool-host'], '底座只写名字，版本与能力由底座拥有')
  const verdict = validateSuiteManifest(loadSuiteManifest(PROBE_DIR).manifest, { baseDir: PROBE_DIR })
  assert.equal(verdict.ok, true, `清单不合 schema：${verdict.errors.join('；')}`)
  const composed = composeSuiteDir(PROBE_DIR)
  assert.equal(composed.ok, true, `组合失败：${composed.errors.join('；')}`)
  assert.equal(
    composed.patch,
    fs.readFileSync(path.join(PROBE_DIR, 'cordis.patch.yml'), 'utf8'),
    'cordis.patch.yml 必须是组合器的原样输出',
  )
  for (const name of ['capyclaw.app.json', 'dsh-suite.json']) {
    const { $schema: schema } = readJson(path.join(PROBE_DIR, name))
    assert.ok(schema, `${name} 缺 $schema`)
    assert.ok(fs.existsSync(path.resolve(PROBE_DIR, schema)), `${name} 的 $schema 指不到文件：${schema}`)
  }
})

test('拼装：产物自包含，拷到仓库外仍能启动并响应', async (t) => {
  const assemble = { suiteDir: PROBE_DIR, id: PROBE.id, kind: 'direct', out: REPO_ROOT }
  assembleSuiteDir({ ...assemble, projectRoot: REPO_ROOT, quiet: true })
  assert.equal(checkSuiteDir(assemble).status, 'fresh', '刚拼完的产物必须是 fresh')
  const installedPkg = readJson(path.join(PROBE_OUT, 'package', 'package.json'))
  assert.equal(installedPkg.dsh?.bundle?.patch, './cordis.patch.yml', '拼装产物必须保留 dsh.bundle.patch')
  assert.equal(installedPkg.dsh?.suite, './dsh-suite.json', '拼装产物必须保留 dsh.suite')
  assert.ok(
    fs.existsSync(path.join(PROBE_OUT, 'package', 'cordis.patch.yml')),
    '拼装产物必须自带 cordis.patch.yml（安装侧要按它加载行）',
  )
  const meta = readJson(path.join(PROBE_OUT, 'package', 'assemble.json'))
  assert.deepEqual(meta.missingDependencies, [], '有依赖没收进产物')
  const base = Array.isArray(meta.basePackages) ? meta.basePackages : Object.keys(meta.basePackages || {})
  assert.ok(base.includes('@capyclaw/tool-host'), `底座包要记进 assemble.json：${base.join(', ')}`)

  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-scaffold-probe-'))
  state.tmp.push(copy)
  state.copy = copy
  fs.cpSync(path.join(PROBE_OUT, 'package'), copy, { recursive: true })
  for (const name of BASE_IN_ARTIFACT) {
    assert.ok(fs.existsSync(path.join(copy, 'node_modules', ...name.split('/'), 'package.json')), `产物缺底座包 ${name}`)
  }

  const runtime = await import(pathToFileURL(path.join(copy, 'node_modules', WORKBENCH_PKG, 'lib', 'workbench.mjs')).href)
  const createWorkbench = Object.values(runtime).find((value) => typeof value === 'function')
  const wb = await createWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}) })
  t.after(() => wb.close())
  const origin = (await wb.app.listen({ port: 0, hostDir: copy })).url
  assert.ok(origin, 'listen 没有给出 url')

  const status = await (await fetch(`${origin}/api/status`)).json()
  assert.equal(status.ok, true)
  assert.equal(status.suite, PROBE.id)
  assert.equal(status.mountPath, PROBE.mountPath)
  assert.deepEqual(wb.registry.TOOLS.map((tool) => tool.name), [TOOL], '示例工具要进注册表')
  const ping = wb.registry.TOOL_IMPL[TOOL]({})
  assert.equal(ping.isError, false)
  assert.equal(JSON.parse(ping.content[0].text).suite, PROBE.id)
})

test('内核挂载：入口插件经真实内核装上工具面、路由卡、HTTP 面、内核呈现面，并能干净释放', async (t) => {
  assert.ok(state.copy, '依赖上一条用例留下的仓库外拷贝')
  const dsh = fakeDsh()
  const kernel = createKernel(dsh.ctx, {}, { host: dsh.host })
  const server = await startDispatch(dsh.routes)
  state.servers.push(server)
  t.after(async () => {
    await kernel.dispose()
    await new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
  })
  const origin = `http://127.0.0.1:${server.address().port}`

  const plugin = await import(pathToFileURL(path.join(state.copy, 'node_modules', WORKBENCH_PKG, 'plugin.mjs')).href)
  dsh.ctx.os = kernel.os
  dsh.track(plugin.apply(dsh.ctx, {}))

  const surface = `${PROBE.mountPath}/api/surface`
  await waitFor(() => dsh.routes.has(`exact ${surface}`), `入口插件没有经内核把表面协议挂到 webServer；内核记录：${JSON.stringify(kernel.os.report().plugins)}`)

  /* 面 1：路由。前缀路由承 HTTP 面；三条 exact 路由是内核替所有工作台统一装配的表面协议。 */
  for (const key of [`prefix ${PROBE.mountPath}`, `exact ${PROBE.mountPath}/__host__`, `exact ${PROBE.mountPath}/embed.js`, `exact ${PROBE.mountPath}/visibility.js`, `exact ${surface}`]) {
    assert.ok(dsh.routes.has(key), `缺路由 ${key}；实际：${[...dsh.routes.keys()].join(' | ')}`)
  }
  assert.equal([...dsh.routes.values()].filter((route) => route.kind === 'prefix').length, 1, '一个 app 只占一个前缀')

  /* 面 2：工具 + 路由卡。领域名 = app id，随之可被模式锁选中——不需要改底座的清单。 */
  /* 原生工具面：app 的工具原样登记；底座只额外带自己的跨领域工具（模式锁），不会混进别的 app 的工具。 */
  assert.ok(dsh.nativeTools.has(TOOL), `原生工具里没有 ${TOOL}；实际：${[...dsh.nativeTools.keys()].join(' | ')}`)
  assert.deepEqual([...dsh.nativeTools.keys()].filter((name) => name !== TOOL && !name.startsWith('mode_')), [])
  assert.equal(JSON.parse((await dsh.nativeTools.get(TOOL).execute({}, {})).content[0].text).suite, PROBE.id)
  const card = dsh.toolHost.routingList().find((entry) => entry.domain === PROBE.id)
  assert.ok(card, '路由表里没有探针的卡')
  assert.deepEqual(card.entryTools, [TOOL])
  assert.equal(card.skill, PROBE.skill)
  assert.ok(dsh.toolHost.modeGate.knownKinds().includes(PROBE.id), '新 app 的领域应当无需改底座即可被模式锁识别')

  /* 面 3：HTTP（经真实 server 分发，走的是 DSH 网页端口的同一种路由语义）。 */
  const get = async (routePath) => {
    const response = await fetch(`${origin}${routePath}`)
    return { status: response.status, text: await response.text() }
  }
  const status = await get(`${PROBE.mountPath}/api/status`)
  assert.equal(status.status, 200)
  assert.equal(JSON.parse(status.text).mountPath, PROBE.mountPath)
  const probe = await get(`${PROBE.mountPath}/__host__`)
  assert.equal(probe.status, 200)
  assert.equal(JSON.parse(probe.text).mountPath, PROBE.mountPath)
  assert.equal(JSON.parse(probe.text).mode, 'embedded')
  const index = await get(`${PROBE.mountPath}/`)
  assert.equal(index.status, 200)
  assert.ok(index.text.includes(PROBE.title), '首页没渲染出标题')
  const embed = await get(`${PROBE.mountPath}/embed.js`)
  assert.equal(embed.status, 200)
  assert.ok(embed.text.includes('CapyclawEmbed'), 'embed.js 不是内核那一份')
  const visibility = await get(`${PROBE.mountPath}/visibility.js`)
  assert.equal(visibility.status, 200)
  assert.ok(visibility.text.includes('CapyclawVisibility'), 'visibility.js 不是内核那一份')
  const handshake = JSON.parse((await get(surface)).text)
  assert.equal(handshake.suite, PROBE.id)
  assert.equal(handshake.embeddable, true)
  assert.equal(handshake.embedPath, PROBE.mountPath)
  assert.equal(handshake.surfaceLifecycleVersion, '1.0.0')

  /* 面 4：MCP。 */
  const mcp = (payload, session = null) => fetch(`${origin}${PROBE.mountPath}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(session ? { 'mcp-session-id': session } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...payload }),
  })
  const init = await mcp({
    id: 0,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'scaffold-contract', version: '0' } },
  })
  assert.equal(init.status, 200)
  const session = init.headers.get('mcp-session-id')
  const listed = await rpcJson(await mcp({ id: 1, method: 'tools/list' }, session))
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), [TOOL])
  const called = await rpcJson(await mcp({ id: 2, method: 'tools/call', params: { name: TOOL, arguments: {} } }, session))
  assert.equal(JSON.parse(called.result.content[0].text).suite, PROBE.id)

  /* 释放：一个 app 卸载后不留路由、不留原生工具。 */
  dsh.disposePlugin()
  await waitFor(() => dsh.routes.size === 0 && dsh.nativeTools.size === 0, `释放后仍有残留：路由 ${[...dsh.routes.keys()].join(' | ')}；工具 ${[...dsh.nativeTools.keys()].join(' | ')}`, 3000)
})

test('生成的测试自己能跑：新 app 一落地就有一份会通过的契约测试', () => {
  const result = runNode(['--test', '--test-isolation=none', 'test/workbench.test.mjs'], path.join(PROBE_DIR, 'workbench'))
  assert.equal(result.status, 0, `生成的测试失败（exit ${result.status}）：\n${result.stderr || ''}`)
})

test('反向对照：表面入口退回 rawPlugin 时闸会拦（R9），撞车与非法参数在写盘前拦住', async () => {
  const apps = await freshApps()
  const entryFile = path.join(PROBE_DIR, 'workbench', 'plugin.mjs')
  fs.writeFileSync(entryFile, [
    "import { createPlugin, rawPlugin } from '@capyclaw/foundation/abi'",
    "export const { name, inject, apply } = createPlugin({",
    "  name: 'scaffold-probe-raw',",
    "  inject: ['webServer'],",
    '  implements: [rawPlugin(({ ctx }) => ctx)],',
    '}, import.meta.url)',
    '',
  ].join('\n'))
  const verdict = checkApps({ apps })
  assert.equal(verdict.ok, false, '闸放过了直连 ctx 的表面入口')
  assert.ok(verdict.issues.some((issue) => issue.includes(`${PROBE.id}:`) && issue.includes('rawPlugin(')), `应当报 R9，实际：${verdict.issues.join(' | ')}`)
  assert.ok(verdict.issues.every((issue) => issue.includes('表面入口')), `只应因表面入口报错，实际：${verdict.issues.join(' | ')}`)

  scaffoldApp(PROBE_ARGS, { apps: APPS, force: true })
  assert.deepEqual(checkApps({ apps }).issues, [], '重新生成后应当恢复 0 问题')

  const clash = { ...PROBE_ARGS, id: `${PROBE.id}-2`, skill: `${PROBE.skill}-2` }
  assert.throws(
    () => scaffoldApp(clash, { apps }),
    /工具前缀 scaffoldprobe_\* 已被 scaffold-probe 占用/,
  )
  assert.equal(fs.existsSync(path.join(DEFAULT_OUT_ROOT, clash.id)), false, '撞车时不得留下半成品目录')
  assert.throws(
    () => scaffoldApp({ ...clash, toolPrefix: 'anotherprobe_' }, { apps }),
    /挂载路径 \/capyclaw\/scaffold-probe 已被 scaffold-probe 占用/,
  )
  assert.equal(fs.existsSync(path.join(DEFAULT_OUT_ROOT, clash.id)), false, '撞车时不得留下半成品目录')

  let written = ''
  assert.equal(runCli(['--id', 'Bad_Id'], { stdout: (line) => { written += line }, stderr: noop }), 2)
  assert.equal(written, '', '用法错误不应写盘')
})
