/** Copied into a generated local-only bundle by verify-dsh; never loaded as a workspace plugin. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { definePlugin, toolProvider, skillProvider, lifecycleHook, httpRouter, uiPanel, runtimeDriver, hostEvent, clientPanel, ownServer, serviceProvider, rawPlugin } from '@capyclaw/foundation/abi'

export const name = 'delivery-real-dsh-probe'
export const inject = ['os', 'tools', 'skills', 'serviceBroker', 'appReady', 'appExit']
export function apply(ctx, config) {
  const state = { status: 'activating', pid: process.pid, phases: [], checks: [], hostEventCount: 0, rawDisposed: false }
  const handles = []
  let cleanup
  const save = () => {
    const text = JSON.stringify(state, null, 2)
    const tmp = `${config.stateFile}.tmp`
    fs.writeFileSync(tmp, text)
    /* Windows 上父进程/杀软可能短暂占用 stateFile，rename 会 EPERM；重试后回退直接写。 */
    for (let i = 0; i < 20; i += 1) {
      try {
        fs.renameSync(tmp, config.stateFile)
        return
      } catch (error) {
        if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      }
    }
    fs.writeFileSync(config.stateFile, text)
    try { fs.rmSync(tmp, { force: true }) } catch { /* 已清理 */ }
  }
  save()
  async function mount(name, requires, implements_) {
    const handle = ctx.os.mount(definePlugin({ name, requires, implements: implements_ }), {}, { baseUrl: import.meta.url, ctx })
    handles.push(handle)
    await handle.waitUntilReady()
    return handle
  }
  const dispose = () => cleanup ??= (async () => {
    const cleanupFailures = []
    state.disposals = []
    for (const handle of [...handles].reverse()) {
      try {
        const outcome = await handle.dispose()
        state.disposals.push({ name: handle.name, ok: outcome?.ok === true,
          errors: (outcome?.errors || []).map((error) => ({ message: error.message, code: error.code, detail: error.detail, stack: error.stack })) })
        save()
        assert.equal(outcome?.ok, true, `dispose failed for ${handle.name}: ${JSON.stringify(state.disposals.at(-1))}`)
      } catch (error) {
        cleanupFailures.push(error)
      }
    }
    try { await ctx.os.net.dispose() } catch (error) { cleanupFailures.push(error) }
    if (cleanupFailures.length) throw new AggregateError(cleanupFailures, cleanupFailures.map((error) => error.message).join('; '))
    assert.equal(ctx.tools.get('delivery_ping'), undefined, 'tool was not unregistered')
    assert.equal((await ctx.skills.list()).some((entry) => entry.name === 'delivery-probe'), false, 'skill was not unregistered')
    assert.deepEqual(state.phases, ['start', 'stop'])
    assert.equal(ctx.get('deliveryProbe'), undefined, 'service-provider did not withdraw its service')
    assert.equal(state.rawDisposed, true, 'raw@1 disposer did not run')
    const eventCount = state.hostEventCount
    ctx.emit('delivery:probe', 'after-dispose')
    assert.equal(state.hostEventCount, eventCount, 'host-event@1 handler was not unregistered')
    const afterDispose = []
    ctx.emit('webserver/index-inject', afterDispose)
    assert.deepEqual(afterDispose, [], 'client-panel@1 handler was not unregistered')
    assert.equal((await ctx.serviceBroker.list()).some((entry) => entry.id === config.childId && entry.running), false, 'child remains running')
    if (state.childPid) assert.throws(() => process.kill(state.childPid, 0), /ESRCH|not found|No such process/)
    await assert.rejects(fetch(`http://127.0.0.1:${config.ownPort}/ping`, { signal: AbortSignal.timeout(1000) }))
    assert.equal(ctx.os.report().failures.length, 0)
    state.checks.push('awaited ABI disposal: tool + skill unregister, lifecycle stop, child exit, HTTP close')
    state.status = 'cleaned'
    save()
  })()
  const unsubscribe = ctx.appReady.onReady(() => {
    void (async () => {
      assert.equal(ctx.os.host, 'dsh')
      state.abi = ctx.os.abi
      const probeService = (name) => {
        try {
          const service = ctx.get(name)
          return {
            ok: service !== undefined,
            type: typeof service,
            keys: service && typeof service === 'object' ? Object.keys(service).slice(0, 30) : null,
          }
        } catch (error) {
          return { ok: false, error: error.message }
        }
      }
      state.services = {
        pluginManager: probeService('pluginManager'),
        serviceBroker: probeService('serviceBroker'),
        assets: probeService('assets'),
      }
      assert.equal(ctx.os.caps.has('os.plugins'), true)
      const bundles = await ctx.os.plugins.listBundles()
      assert.ok(Array.isArray(bundles))
      assert.equal(ctx.os.caps.has('os.proc'), true)
      assert.ok(Array.isArray(await ctx.os.proc.list()))
      state.checks.push('os.plugins/os.proc host facades are callable')
      save()
      await mount('delivery-tools', ['os.tools@^1'], [toolProvider({ namespace: 'delivery', provide: () => ({
        TOOLS: [{ name: 'ping', description: 'Local deterministic delivery probe', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }],
        TOOL_IMPL: { ping: async ({ text }) => ({ text: `real-dsh:${text}`, pid: process.pid }) },
      }) })])
      const tool = ctx.tools.get('delivery_ping')
      assert.equal(typeof tool?.execute, 'function')
      state.toolResult = await tool.execute({ text: config.nonce })
      assert.deepEqual(state.toolResult, { text: `real-dsh:${config.nonce}`, pid: process.pid })
      state.checks.push('actual dsh tools registry lookup and host-side execute (no LLM)')
      await mount('delivery-skill', ['os.skills@^1'], [skillProvider({ skill: './skills/delivery-probe' })])
      const skill = await ctx.skills.get('delivery-probe')
      assert.match(skill.content, /Deterministic delivery skill/)
      state.checks.push('actual dsh skills provider discovery and content retrieval')
      await mount('delivery-lifecycle', [], [lifecycleHook({
        async onStart() { await delay(10); state.phases.push('start') },
        async onStop() { await delay(10); state.phases.push('stop') },
      })])
      await mount('delivery-events', [], [hostEvent({
        event: 'delivery:probe',
        handler(value) { state.hostEventCount += 1; state.hostEventValue = value },
      })])
      ctx.emit('delivery:probe', config.nonce)
      assert.equal(state.hostEventValue, config.nonce)
      state.checks.push('host-event@1 registers on the real Cordis ctx and receives emitted events')
      await mount('delivery-service', [], [serviceProvider({
        service: 'deliveryProbe',
        provide: () => ({ ping: () => `probe:${config.nonce}` }),
      })])
      assert.equal(ctx.get('deliveryProbe')?.ping(), `probe:${config.nonce}`)
      state.checks.push('service-provider@1 publishes a real Cordis service')
      await mount('delivery-client', [], [clientPanel({
        bootGlobals: () => ({ __DELIVERY_CLIENT__: config.nonce }),
      })])
      const clientTable = []
      ctx.emit('webserver/index-inject', clientTable)
      assert.deepEqual(clientTable, [{ kind: 'global', name: '__DELIVERY_CLIENT__', value: config.nonce }])
      state.checks.push('client-panel@1 injects boot globals through webserver/index-inject')
      await mount('delivery-own', [], [ownServer({
        id: 'delivery-own',
        port: config.ownPort,
        handler(req, res) {
          if (req.url !== '/ping') {
            res.writeHead(404)
            res.end()
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ nonce: config.nonce, pid: process.pid }))
        },
      })])
      const own = await fetch(`http://127.0.0.1:${config.ownPort}/ping`).then((response) => response.json())
      assert.deepEqual(own, { nonce: config.nonce, pid: process.pid })
      state.checks.push('own-server@1 binds a real loopback origin and serves requests')
      await mount('delivery-raw', [], [rawPlugin(({ ctx: rawCtx }) => {
        assert.equal(typeof rawCtx.get, 'function')
        assert.equal(typeof rawCtx.emit, 'function')
        return () => { state.rawDisposed = true; save() }
      })])
      state.checks.push('raw@1 receives the real Cordis ctx and disposes')
      await mount('delivery-http', ['os.net@^1'], [httpRouter({ mount: '/delivery-api', routes: (app) => app.use(async (_req, res, url) => {
        if (url.pathname !== '/ping') return false
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ nonce: config.nonce, pid: process.pid }))
        return true
      }) })])
      await mount('delivery-panel', ['os.ui@^1'], [uiPanel({ mount: '/delivery-ui', root: './ui' })])
      const listening = await ctx.os.net.ready()
      state.url = listening.url
      await mount('delivery-child', ['os.proc@^1'], [runtimeDriver({
        id: config.childId, entry: './child.mjs', port: config.childPort,
        health: { path: '/healthz' }, env: () => ({ ELECTRON_RUN_AS_NODE: '1' }),
      })])
      const child = (await ctx.serviceBroker.list()).find((entry) => entry.id === config.childId)
      assert.equal(child.running, true)
      state.childPid = child.pid
      const health = await fetch(`http://127.0.0.1:${config.childPort}/healthz`).then((response) => response.json())
      assert.equal(health.pid, state.childPid)
      state.checks.push('actual broker-owned controlled child HTTP readiness and PID')
      assert.equal(ctx.os.report().failures.length, 0)
      state.status = 'ready'
      save()
      const deadline = Date.now() + (config.holdMs || 0) + 120000
      while (!fs.existsSync(config.stopFile)) {
        if (Date.now() > deadline) throw new Error('parent did not request cleanup')
        await delay(100)
      }
      await dispose()
      ctx.appExit(0)
    })().catch((error) => {
      state.error = error.stack || String(error)
      state.status = 'failed'
      save()
      console.error(error)
      ctx.appExit(1)
    })
  })
  return async () => {
    unsubscribe()
    try { await dispose() } catch (error) {
      state.status = 'failed'
      state.cleanupError = error.stack || String(error)
      save()
      throw error
    }
  }
}
