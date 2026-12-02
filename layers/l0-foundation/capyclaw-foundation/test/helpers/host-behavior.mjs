import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createToolHost } from '../../../../l1-drivers/capyclaw-tool-host/src/index.mjs'
import { createServiceHost } from '../../../../l1-drivers/capyclaw-service-host/src/index.mjs'
import { createEditorHostService } from '../../../../l1-drivers/capyclaw-editor-host/src/index.mjs'
import {
  assertHostContract, createDshHost, createMemoryHost, createKernel,
  definePlugin, skillProvider, toolProvider, httpRouter, uiPanel, runtimeDriver, lifecycleHook,
} from '../../runtime/index.mjs'

const quietLog = { debug() {}, info() {}, warn() {}, error() {} }

/** All files/processes/locks live under a new temp root; never touch a dsh profile. */
export function createBehaviorFiles() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foundation-host-behavior-'))
  fs.mkdirSync(path.join(root, 'skills', 'demo'), { recursive: true })
  fs.mkdirSync(path.join(root, 'ui'))
  fs.mkdirSync(path.join(root, 'server'))
  fs.writeFileSync(path.join(root, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Host behavior fixture\n---\n\n# Demo\nHost behavior body\n')
  fs.writeFileSync(path.join(root, 'ui', 'index.html'), '<!doctype html><h1>Host behavior panel</h1>')
  // IPC acknowledgement proves an actual child was started, not merely recorded.
  fs.writeFileSync(path.join(root, 'server', 'relay.mjs'), "process.send({ ready: true, pid: process.pid }); setInterval(() => {}, 1000)\n")
  return { root, baseUrl: pathToFileURL(path.join(root, 'plugin.mjs')).href }
}

export function createMemoryBehaviorHost() {
  const host = createMemoryHost({ log: quietLog })
  return {
    host,
    providers: () => host.state.providers,
    tools: () => host.state.tools.flatMap(({ registry, namespace }) => registry.TOOLS.map((tool) => ({
      name: `${namespace}_${tool.name}`, execute: registry.TOOL_IMPL[tool.name],
    }))),
    service: (id) => host.state.services.get(id),
    assertStopped: (id) => assert.equal(host.state.services.has(id), false),
    cleanup: async () => {},
    realIO: false,
  }
}

/**
 * dsh adapter + real repository service/tool/editor sources. The ctx registries
 * and broker are controlled fixtures, NOT a real dsh runtime or Cordis profile.
 * The broker owns only ChildProcess handles it created; no PID/name discovery.
 */
export function createDshCombinationBehaviorHost({ root }) {
  const providers = []
  const tools = new Map()
  const services = new Map()
  const stopped = new Set()
  const sharedHosts = []
  const pendingStops = new Map()
  const sourceServiceHost = createServiceHost()

  function stop(id) {
    if (pendingStops.has(id)) return pendingStops.get(id)
    const entry = services.get(id)
    if (!entry) return Promise.resolve()
    const pending = (async () => {
      const child = entry.child
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit')
        child.kill()
        await exited
      }
      services.delete(id)
      stopped.add(id)
    })()
    pendingStops.set(id, pending)
    return pending
  }

  const ctx = {
    logger: quietLog,
    skills: {
      registerProvider(factory) {
        const provider = factory()
        providers.push(provider)
        return () => {
          const index = providers.indexOf(provider)
          if (index >= 0) providers.splice(index, 1)
        }
      },
    },
    tools: {
      register(tool) {
        assert.equal(tools.has(tool.name), false)
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    toolHost: createToolHost(),
    serviceHost: {
      ...sourceServiceHost,
      createSharedHost(options) {
        const shared = sourceServiceHost.createSharedHost(options)
        const listen = shared.listen.bind(shared)
        // Explicit isolated locks/discovery; listen on an ephemeral loopback port.
        shared.listen = (listenOptions) => listen({ ...listenOptions, hostDir: path.join(root, 'http'), allowReuse: false })
        sharedHosts.push(shared)
        return shared
      },
    },
    editorHost: createEditorHostService(),
    serviceBroker: {
      async start(spec) {
        assert.equal(services.has(spec.id), false)
        const child = spawn(spec.cmd[0], spec.cmd.slice(1), {
          cwd: spec.cwd || root,
          env: { ...process.env, ...spec.env },
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          windowsHide: true,
        })
        const entry = { ...spec, child }
        services.set(spec.id, entry)
        let stderr = ''
        child.stderr.on('data', (chunk) => { stderr += chunk })
        try {
          const message = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => finish(new Error(`child readiness timed out: ${stderr}`)), 5000)
            function finish(error, value) {
              clearTimeout(timer)
              child.off('message', onMessage)
              child.off('error', onError)
              child.off('exit', onExit)
              if (error) reject(error)
              else resolve(value)
            }
            const onMessage = (value) => finish(null, value)
            const onError = (error) => finish(error)
            const onExit = () => finish(new Error(`child exited before readiness: ${stderr}`))
            child.once('message', onMessage)
            child.once('error', onError)
            child.once('exit', onExit)
          })
          assert.equal(message.ready, true)
          assert.equal(message.pid, child.pid)
          return { services: [{ id: spec.id, pid: child.pid }], errors: [] }
        } catch (error) {
          await stop(spec.id)
          throw error
        }
      },
      stop,
    },
  }
  return {
    host: createDshHost(ctx),
    providers: () => providers,
    tools: () => [...tools.values()],
    service: (id) => services.get(id),
    assertStopped(id) {
      assert.equal(services.has(id), false, 'await dispose must wait for child exit')
      assert.equal(stopped.has(id), true)
    },
    async cleanup() {
      await Promise.all([...services.keys()].map(stop))
      await Promise.all(sharedHosts.map((shared) => shared.close()))
    },
    realIO: true,
  }
}

/** Identical descriptors and resource/lifecycle assertions run against each host. */
export async function assertHostBehavior(t, createHost) {
  const files = createBehaviorFiles()
  const fixture = createHost(files)
  const host = assertHostContract(fixture.host)
  const kernel = createKernel(null, { http: { hostId: `conformance-${path.basename(files.root)}`, port: 0 } }, { host })
  const handles = []
  t.after(async () => {
    try {
      for (const handle of [...handles].reverse()) await handle.dispose()
      await kernel.dispose()
      await kernel.os.net.dispose()
    } finally {
      await fixture.cleanup()
      fs.rmSync(files.root, { recursive: true, force: true })
    }
  })
  async function mount(spec) {
    const handle = kernel.os.mount(spec, {}, { baseUrl: files.baseUrl })
    handles.push(handle)
    await handle.ready
    return handle
  }

  assert.equal(kernel.os.host, host.kind)
  assert.equal(kernel.os.report().kernel.host, host.kind)
  /* 框架核心 mode_lock/mode_status 随首个 os.tools 安装方注册（引用计数共享），
   * 故工具断言按名字/最终清空，不锁定中途绝对数量。 */
  const hasTool = (name) => fixture.tools().some((t) => t.name === name)
  const skills = await mount(definePlugin({
    name: 'conformance-skill', requires: ['os.skills@^1'],
    implements: [skillProvider({ skill: './skills/demo' })],
  }))
  assert.equal(fixture.providers().length, 1)
  const provider = fixture.providers()[0]
  const candidates = await provider.list()
  assert.equal(candidates[0].name, 'demo')
  assert.match((await provider.get(candidates[0])).content, /Host behavior body/)
  await assert.rejects(provider.get({ name: 'missing' }), /missing/)

  const tools = await mount(definePlugin({
    name: 'conformance-tools', requires: ['os.tools@^1'],
    implements: [toolProvider({ namespace: 'demo', provide: () => ({
      TOOLS: [{ name: 'ping', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }],
      TOOL_IMPL: { ping: async ({ text }) => ({ text: `pong:${text}` }) },
    }) })],
  }))
  assert.ok(hasTool('demo_ping'), 'demo_ping 已注册')
  const demoTool = fixture.tools().find((t) => t.name === 'demo_ping')
  /* 原生面 execute 的返回形态：dsh 宿主经 registerWithDsh 归一为 MCP content（B 轴 P0-2），
   * memory 参考宿主保留裸 {text}。conformance 断言语义内容一致，不锁定外层包装。 */
  const pong = await demoTool.execute({ text: 'hello' })
  const pongText = Array.isArray(pong?.content) ? pong.content.map((c) => c.text).join('') : pong?.text
  assert.equal(pongText, 'pong:hello')

  const router = await mount(definePlugin({
    name: 'conformance-router', requires: ['os.net@^1'],
    implements: [httpRouter({ mount: '/demo-api', routes: (app) => app.use(async (_req, res, url) => {
      if (url.pathname !== '/ping') return false
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('pong')
      return true
    }) })],
  }))
  const panel = await mount(definePlugin({
    name: 'conformance-ui', requires: ['os.ui@^1'],
    implements: [uiPanel({ mount: '/demo-ui', root: './ui' })],
  }))
  assert.deepEqual(kernel.os.net.children().sort(), ['/demo-api', '/demo-ui'])
  const listening = await kernel.os.net.ready()
  if (fixture.realIO) {
    const response = await fetch(`${listening.url}/demo-api/ping`, { signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'pong')
    const ui = await fetch(`${listening.url}/demo-ui/`, { signal: AbortSignal.timeout(5000) })
    assert.equal(ui.status, 200)
    assert.match(await ui.text(), /Host behavior panel/)
  }

  const phases = []
  const lifecycle = await mount(definePlugin({
    name: 'conformance-lifecycle', implements: [lifecycleHook({
      async onStart() { await delay(5); phases.push('start') },
      async onStop() { await delay(5); phases.push('stop') },
      onInstall() {}, onUpgrade() {},
    })],
  }))
  assert.deepEqual(phases, ['start'])
  assert.deepEqual(kernel.os.hooks.list(), { install: ['conformance-lifecycle'], upgrade: ['conformance-lifecycle'] })

  const driver = await mount(definePlugin({
    name: 'conformance-driver', requires: ['os.proc@^1'],
    implements: [runtimeDriver({ id: 'demo-relay', entry: './server/relay.mjs', port: 39001 })],
  }))
  assert.equal(fixture.service('demo-relay').ports.main, 39001)
  assert.equal(kernel.os.report().failures.length, 0)
  await driver.dispose()
  await driver.dispose()
  fixture.assertStopped('demo-relay')
  await lifecycle.dispose()
  await lifecycle.dispose()
  assert.deepEqual(phases, ['start', 'stop'])
  assert.deepEqual(kernel.os.hooks.list(), { install: [], upgrade: [] })
  for (const handle of [panel, router, tools, skills]) {
    await handle.dispose()
    await handle.dispose()
  }
  assert.equal(fixture.providers().length, 0)
  assert.equal(hasTool('demo_ping'), false)
  assert.deepEqual(kernel.os.net.children(), [])
  assert.deepEqual(kernel.os.report().plugins, [])
  // Kernel shutdown must also await and unregister resources still mounted.
  await mount(skills.spec)
  await mount(tools.spec)
  await mount(lifecycle.spec)
  assert.equal(fixture.providers().length, 1)
  assert.ok(hasTool('demo_ping'))
  await kernel.dispose()
  await kernel.dispose()
  assert.deepEqual(phases, ['start', 'stop', 'start', 'stop'])
  assert.equal(fixture.providers().length, 0)
  assert.equal(fixture.tools().length, 0)
  assert.deepEqual(kernel.os.hooks.list(), { install: [], upgrade: [] })
  assert.deepEqual(kernel.os.report().plugins, [])
  assert.deepEqual(kernel.os.report().failures, [])
  // Check raw Host registration disposers too: loader idempotence alone would
  // mask a broken host disposer that fails when called a second time.
  const unregisterSkill = host.skills().registerProvider(() => provider)
  assert.equal(typeof unregisterSkill, 'function')
  assert.equal(fixture.providers().length, 1)
  unregisterSkill()
  unregisterSkill()
  assert.equal(fixture.providers().length, 0)
  const unregisterTools = host.tools().register({
    TOOLS: [{ name: 'probe' }], TOOL_IMPL: { probe: () => 'probe' },
  }, { namespace: 'raw' })
  assert.equal(typeof unregisterTools, 'function')
  /* dsh 门面走 createToolHost 服务级 registerWithDsh（自动注入 modeGate），
   * 故 raw 注册也会带上核心 mode_lock/mode_status；memory 门面无闸⇒仅 probe。 */
  assert.ok(hasTool('raw_probe'))
  assert.deepEqual(
    fixture.tools().map((t) => t.name).sort(),
    fixture.realIO ? ['mode_lock', 'mode_status', 'raw_probe'] : ['raw_probe'],
  )
  unregisterTools()
  unregisterTools()
  assert.deepEqual(fixture.tools(), [], 'raw 安装方释放后核心引用归零⇒全摘')
  if (fixture.realIO) {
    await assert.rejects(fetch(`${listening.url}/healthz`, { signal: AbortSignal.timeout(2000) }), /fetch failed/)
  }
}
