// Real-DSH activation probe for @capyclaw/capyclaw. Runs inside an isolated DSH_HOME.
// It never touches the user's real profile. It calls CapyClaw's read-only tools and
// asserts OS detection + preview-only behavior, then exits cleanly on a stop file.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const name = 'capyclaw-real-dsh-probe'
export const inject = ['tools', 'appReady', 'appExit', 'pluginManager']

export async function apply(ctx, config) {
  const state = { status: 'activating', pid: process.pid, checks: [], diagnostics: {} }
  const save = () => {
    const tmp = `${config.stateFile}.tmp`
    const data = `${JSON.stringify(state, null, 2)}\n`
    for (let attempt = 0; attempt < 5; attempt++) {
      try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, config.stateFile); return }
      catch (error) { if (error.code !== 'EPERM' && error.code !== 'EBUSY') throw error }
    }
    fs.writeFileSync(config.stateFile, data)
  }
  save()

  // Headless `dsh --profile` provides no webServer (that service belongs to the
  // web/desktop GUI host). To exercise the wizard HTTP API inside a REAL DSH
  // host, provide a contract-faithful webServer shim backed by a real loopback
  // HTTP server: {register({kind,path,handler}), port, getOrigin()}. This proves
  // route registration + real HTTP transport, NOT desktop GUI rendering.
  const routes = []
  const server = http.createServer(async (req, res) => {
    let pathname = '/'
    try { pathname = new URL(req.url, 'http://127.0.0.1').pathname } catch { /* malformed */ }
    // Faithful to WebServer.responderFor: exact match first, then longest-prefix-wins
    // where prefix p matches p itself and p/<anything> (p is registered WITHOUT a
    // trailing slash — a trailing-slash prefix would never match p/<anything>).
    let route = routes.find((r) => r.kind === 'exact' && pathname === r.path)
    if (!route) {
      let best
      for (const r of routes) {
        if (r.kind !== 'prefix') continue
        if (pathname !== r.path && !pathname.startsWith(`${r.path}/`)) continue
        if (!best || r.path.length > best.path.length) best = r
      }
      route = best
    }
    if (!route) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return }
    try {
      if (typeof route.resource === 'function') {
        // Faithful to WebServer.serveResource: a resource answers GET/HEAD only; any
        // other method is 405 (this is what the desktop dsh-app:// bridge enforces).
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return }
        const request = new Request(`http://127.0.0.1:${server.address()?.port || 0}${req.url}`, { method: req.method })
        const response = await route.resource(request)
        res.writeHead(response.status, Object.fromEntries(response.headers))
        const buf = Buffer.from(await response.arrayBuffer())
        res.end(req.method === 'HEAD' ? undefined : buf)
      } else {
        route.handler(req, res)
      }
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(String(error?.message || error))
    }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const webServerShim = {
    register({ kind = 'prefix', path: routePath, handler, resource }) {
      const entry = { kind, path: routePath, handler, resource }
      routes.push(entry)
      return () => { const i = routes.indexOf(entry); if (i >= 0) routes.splice(i, 1) }
    },
    get port() { return server.address()?.port || 0 },
    getOrigin() { return `http://127.0.0.1:${server.address()?.port || 0}` },
  }
  let provideOff = null
  try { provideOff = ctx.provide('webServer', webServerShim) } catch { /* provide unavailable */ }
  state.diagnostics.webServerProvided = Boolean(provideOff)

  // The host may return the raw tool value, a content array, or {content:[{type:'text',text}]}.
  const unwrap = (result) => {
    if (result == null) return result
    const fromContent = (content) => {
      if (!Array.isArray(content)) return null
      const text = content.find((c) => c && c.type === 'text')
      if (!text) return null
      try { return JSON.parse(text.text) } catch { return null }
    }
    if (Array.isArray(result)) return fromContent(result) ?? result
    if (Array.isArray(result.content)) return fromContent(result.content) ?? result
    return result
  }

  const readDeps = () => {
    try { return Object.keys(JSON.parse(fs.readFileSync(`${config.profileDir}/package.json`, 'utf8')).dependencies || {}) }
    catch { return null }
  }

  // Cross-isolation-branch lookup of the host webServer (same approach as the plugin).
  const findWebServer = () => {
    try { if (typeof ctx.get === 'function') { const s = ctx.get('webServer'); if (s?.register) return s } } catch { /* other branch */ }
    try {
      const store = ctx?.root?.store
      if (store && typeof store === 'object') {
        for (const key of Reflect.ownKeys(store)) {
          const impl = store[key]
          if (impl?.name === 'webServer' && impl.value?.register) return impl.value
        }
      }
    } catch { /* store shape differs */ }
    try { const s = ctx.webServer; if (s?.register) return s } catch { /* undeclared */ }
    return null
  }

  const unsubscribe = ctx.appReady.onReady(() => {
    void (async () => {
      state.diagnostics.profileContext = Boolean(ctx.profileContext)
      state.diagnostics.pluginManager = Boolean(ctx.pluginManager)
      const manifestTool = ctx.tools.get('capyclaw_manifest')
      const statusTool = ctx.tools.get('capyclaw_status')
      const syncTool = ctx.tools.get('capyclaw_sync')
      state.diagnostics.capyclawToolsRegistered = Boolean(manifestTool && statusTool && syncTool)
      if (!manifestTool || !statusTool || !syncTool) {
        throw new Error(`CapyClaw tools not registered in real host (profileContext=${state.diagnostics.profileContext}, pluginManager=${state.diagnostics.pluginManager})`)
      }
      state.checks.push('capyclaw tools registered in real DSH host')

      const depsBefore = readDeps()

      const manifestRaw = await manifestTool.execute({})
      const manifest = unwrap(manifestRaw)
      state.diagnostics.manifestShape = Array.isArray(manifestRaw?.content) ? 'content-wrapped' : typeof manifestRaw
      if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.packages) || manifest.packages.length === 0) {
        throw new Error(`capyclaw_manifest returned unexpected manifest: ${JSON.stringify(manifest).slice(0, 400)}`)
      }
      state.checks.push(`capyclaw_manifest returns portable schema v1 with ${manifest.packages.length} starter packages`)

      const status = unwrap(await statusTool.execute({}))
      if (status?.platform !== 'windows') throw new Error(`capyclaw_status expected platform windows on this host, got ${status?.platform}`)
      state.checks.push('capyclaw_status detects the real host OS as windows')

      const preview = unwrap(await syncTool.execute({ platform: 'windows' }))
      if (preview?.mode !== 'preview' || preview?.platform !== 'windows') {
        throw new Error(`capyclaw_sync preview expected mode=preview platform=windows, got ${JSON.stringify({ mode: preview?.mode, platform: preview?.platform })}`)
      }
      state.checks.push('capyclaw_sync default is read-only preview for windows')

      for (const platform of ['macos', 'linux']) {
        const plan = unwrap(await syncTool.execute({ platform }))
        if (plan?.platform !== platform) throw new Error(`capyclaw_sync platform override ${platform} not honored: ${plan?.platform}`)
        state.checks.push(`capyclaw_sync plans for ${platform} via platform override`)
      }

      const depsAfter = readDeps()
      if (depsBefore && depsAfter && JSON.stringify(depsBefore) !== JSON.stringify(depsAfter)) {
        throw new Error('preview mutated profile dependencies (must be read-only)')
      }
      state.checks.push('preview left profile package.json dependencies unchanged (read-only)')

      // Wizard host API: prove scan -> consent-bound apply -> progress over real HTTP.
      const setupTool = ctx.tools.get('capyclaw_setup')
      if (!setupTool) throw new Error('capyclaw_setup tool missing in real host')
      const setup = unwrap(await setupTool.execute({}))
      if (setup?.mode !== 'scan' || !setup?.wizard?.apiPrefix) {
        throw new Error(`capyclaw_setup did not return a scan plan + wizard metadata: ${JSON.stringify(setup).slice(0, 300)}`)
      }
      state.checks.push('capyclaw_setup returns a scan plan with wizard API metadata')

      const webServer = findWebServer()
      state.diagnostics.webServer = Boolean(webServer)
      const origin = webServer
        ? ((typeof webServer.getOrigin === 'function' && String(webServer.getOrigin() || '')) || (webServer.port ? `http://127.0.0.1:${webServer.port}` : ''))
        : ''
      state.diagnostics.wizardOrigin = origin || null
      const api = (webServer && origin) ? origin.replace(/\/+$/, '') + setup.wizard.apiPrefix : null
      const call = api ? async (route, params) => {
        // GET-only with query params: the wizard API is a resource route (the desktop
        // dsh-app:// bridge answers GET/HEAD only). Mirrors the client's encoding.
        const q = new URLSearchParams()
        for (const [k, v] of Object.entries(params || {})) {
          if (Array.isArray(v)) v.forEach((x) => q.append(k, String(x)))
          else if (typeof v === 'boolean') q.set(k, v ? '1' : '0')
          else if (v !== undefined && v !== null) q.set(k, String(v))
        }
        const qs = q.toString()
        const res = await fetch(api + route + (qs ? '?' + qs : ''))
        return { code: res.status, body: await res.json() }
      } : null
      if (call) {
        let state0 = null
        try { state0 = await call('state') } catch (error) { state.diagnostics.wizardApi = `http-unreachable: ${error.message}` }
        if (state0) {
          if (!state0.body?.ok) throw new Error(`wizard state route returned ${JSON.stringify(state0.body)}`)
          // Empty manifest => a network-free apply that still exercises consent -> progress.
          const emptyManifest = path.join(path.dirname(config.stateFile), 'wizard-empty-manifest.json')
          fs.writeFileSync(emptyManifest, JSON.stringify({ schemaVersion: 1, name: 'wizard-e2e', packages: [], bundles: [], remove: [] }))
          const scan = await call('scan', { manifestPath: emptyManifest })
          const scanId = scan.body?.job?.id
          if (!scanId) throw new Error(`wizard scan did not return a job: ${JSON.stringify(scan.body)}`)
          let scanJob
          for (let i = 0; i < 200; i += 1) { scanJob = (await call(`jobs/${scanId}`)).body?.job; if (scanJob?.status === 'done' || scanJob?.status === 'failed') break; await delay(50) }
          if (scanJob?.status !== 'done') throw new Error(`wizard scan did not complete: ${JSON.stringify(scanJob)}`)
          const apply = await call('apply', { scanId, exclude: [] })
          const applyId = apply.body?.job?.id
          if (!applyId) throw new Error(`wizard apply did not return a job: ${JSON.stringify(apply.body)}`)
          let applyJob
          for (let i = 0; i < 200; i += 1) { applyJob = (await call(`jobs/${applyId}`)).body?.job; if (applyJob?.status === 'done' || applyJob?.status === 'failed') break; await delay(50) }
          if (applyJob?.status !== 'done' || applyJob?.ok !== true || applyJob?.percent !== 100) {
            throw new Error(`wizard apply did not reach 100% ok: ${JSON.stringify(applyJob)}`)
          }
          const state1 = await call('state')
          if (state1.body?.onboarded !== true) throw new Error('wizard apply did not mark onboarding complete')
          state.diagnostics.wizardApi = true
          state.checks.push('wizard resource API over real loopback HTTP (GET-only, webServer contract shim, not desktop GUI): scan -> consent-bound apply -> 100% progress -> onboarding marked')
        }
      } else {
        state.diagnostics.wizardApi = webServer ? 'no-origin' : 'no-webServer'
      }

      // Runtime-status + enable: prove the health check and single/bulk enable over real
      // HTTP with the real plugin manager. Deterministically exercise disable -> health ->
      // enable on a safe bundle (never capyclaw itself, the probe, or core management rows).
      if (call) {
        const healthTool = ctx.tools.get('capyclaw_health')
        if (!healthTool) throw new Error('capyclaw_health tool missing in real host')
        const toolHealth = unwrap(await healthTool.execute({}))
        const h0 = (await call('health')).body
        if (!h0?.ok || !Array.isArray(h0.running) || !Array.isArray(h0.disabled)) {
          throw new Error(`health route did not return a classification: ${JSON.stringify(h0).slice(0, 300)}`)
        }
        if (JSON.stringify(toolHealth.disabled) !== JSON.stringify(h0.disabled)) {
          throw new Error('capyclaw_health tool and health route disagree')
        }
        state.diagnostics.health = { running: h0.running.length, disabled: h0.disabled.length, blocked: h0.blocked.length, missing: h0.missing.length }
        // The health check must be manifest-driven (reconcile the shipped dependency list),
        // never a manager-only inventory that can silently report a false all-clear.
        if (h0.source !== 'manifest') throw new Error(`health is not manifest-driven: source=${h0.source}`)
        if (!(h0.total > 0) || !Array.isArray(h0.items)) throw new Error('manifest health returned no items')
        if (!h0.items.some((i) => i.state === 'missing')) throw new Error('isolated profile should report missing manifest dependencies')
        state.diagnostics.health.source = h0.source
        state.diagnostics.health.total = h0.total
        state.diagnostics.health.mismatch = (h0.mismatch || []).length
        state.diagnostics.health.pending = (h0.pending || []).length
        state.diagnostics.health.livenessVerified = h0.livenessVerified
        if (!Array.isArray(h0.pending)) throw new Error('health must expose a pending (enabled-but-not-running) list')
        // Version visibility: health/state must report the plugin's own version so a user
        // screenshot confirms exactly which build is deployed on their device.
        if (!/^\d+\.\d+\.\d+/.test(String(h0.version || ''))) throw new Error(`health did not report a plugin version: ${JSON.stringify(h0.version)}`)
        state.diagnostics.health.version = h0.version
        if (h0.livenessVerified && !h0.items.every((i) => 'fiberPhase' in i)) throw new Error('verified liveness must expose per-item fiberPhase')
        state.checks.push('manifest-driven dependency health (source=manifest; running/pending/disabled/missing/mismatch; real fiberPhase liveness)')
        // Conflict detection route: read-only list of plugins blocking suites (superseded
        // standalone skills / built-in account takeover). Empty in this clean profile.
        const cf = (await call('conflicts')).body
        if (!cf.ok || !Array.isArray(cf.conflicts)) throw new Error('conflicts route must return {ok, conflicts[]}')
        state.diagnostics.conflicts = cf.conflicts.length
        state.checks.push(`conflict detection route: ${cf.conflicts.length} blockers in this clean profile (consent-gated disable via repair confirmDisable)`)
        const safeTarget = h0.running.find((n) => /service-broker|editor-host|service-host/.test(n))
          || h0.running.find((n) => n.startsWith('@capyclaw/') && n !== '@capyclaw/capyclaw' && !/probe/.test(n))
        let enabledBack = null
        if (h0.disabled.length > 0) {
          enabledBack = h0.disabled[0]
        } else if (safeTarget) {
          const stop = await call('stop-bundle', { name: safeTarget })
          if (!stop.body?.ok) throw new Error(`could not disable ${safeTarget} for the enable test: ${JSON.stringify(stop.body)}`)
          const hMid = (await call('health')).body
          if (!hMid.disabled.includes(safeTarget)) throw new Error(`health did not list ${safeTarget} as disabled after stop-bundle`)
          enabledBack = safeTarget
        }
        if (enabledBack) {
          const en = await call('enable', { names: [enabledBack] })
          const enId = en.body?.job?.id
          if (!enId) throw new Error(`enable did not return a job: ${JSON.stringify(en.body)}`)
          let enJob
          for (let i = 0; i < 200; i += 1) { enJob = (await call(`jobs/${enId}`)).body?.job; if (enJob?.status === 'done' || enJob?.status === 'failed') break; await delay(50) }
          if (enJob?.status !== 'done' || enJob?.ok !== true || enJob?.percent !== 100) {
            throw new Error(`enable job did not reach 100% ok: ${JSON.stringify(enJob)}`)
          }
          const hAfter = (await call('health')).body
          if (hAfter.disabled.includes(enabledBack)) throw new Error(`${enabledBack} still disabled after enable`)
          const liveNow = hAfter.running.includes(enabledBack)
          const pendingNow = (hAfter.pending || []).includes(enabledBack)
          if (!liveNow && !pendingNow) throw new Error(`${enabledBack} neither running nor pending after enable: ${JSON.stringify(hAfter).slice(0, 300)}`)
          state.diagnostics.healthEnable = { target: enabledBack, ok: true, live: liveNow, livenessVerified: hAfter.livenessVerified }
          state.checks.push('runtime-status health + real enable (disable -> disabled -> enable 100% -> enabled; live or pending per host HMR)')
          // "拉起运行" (activate): bring up an enabled-but-not-running dependency. The headless
          // host has no hot reload, so activation MUST report restart-required honestly (a manual
          // restart step), never a false success. With HMR it would activate live.
          if (pendingNow) {
            const act = await call('activate', { names: [enabledBack] })
            const actId = act.body?.job?.id
            if (!actId) throw new Error(`activate did not return a job: ${JSON.stringify(act.body)}`)
            let actJob
            for (let i = 0; i < 200; i += 1) { actJob = (await call(`jobs/${actId}`)).body?.job; if (actJob?.status === 'done' || actJob?.status === 'failed') break; await delay(50) }
            if (!actJob || (actJob.status !== 'done' && actJob.status !== 'failed')) throw new Error(`activate job did not finish: ${JSON.stringify(actJob)}`)
            const r0 = (actJob.results || [])[0]
            if (actJob.ok === true && r0?.application === 'applied') {
              state.diagnostics.activate = { target: enabledBack, application: 'applied', ok: true }
            } else {
              if (r0?.application !== 'restart-required') throw new Error(`headless activate should be restart-required, got ${JSON.stringify(r0).slice(0, 300)}`)
              if (r0?.manual?.kind !== 'restart') throw new Error('restart-required activate must carry a restart manual step')
              state.diagnostics.activate = { target: enabledBack, application: 'restart-required', ok: false, manual: 'restart' }
            }
            state.checks.push('activate (拉起运行) job runs and reports restart-required honestly on the headless host')
          } else {
            state.diagnostics.activate = { ok: true, note: 'target became live immediately (HMR); nothing pending to activate' }
          }
        } else {
          state.diagnostics.healthEnable = { ok: true, note: 'no disabled bundle and no safe target; health read-only verified' }
          state.checks.push('runtime-status health check (read-only; nothing to enable in this profile)')
        }
      }

      if (config.stress) {
        const iterations = config.stress.iterations || 100
        const concurrency = config.stress.concurrency || 16
        const platforms = ['windows', 'macos', 'linux']
        const heapBefore = process.memoryUsage().heapUsed
        let calls = 0
        for (let i = 0; i < iterations; i++) {
          const s = unwrap(await statusTool.execute({}))
          if (s?.platform !== 'windows') throw new Error(`stress status drift at iteration ${i}: ${s?.platform}`)
          const expected = platforms[i % 3]
          const p = unwrap(await syncTool.execute({ platform: expected }))
          if (p?.mode !== 'preview' || p?.platform !== expected) throw new Error(`stress preview drift at iteration ${i}`)
          calls += 2
        }
        for (let round = 0; round < 5; round++) {
          const batch = Array.from({ length: concurrency }, (_, k) => syncTool.execute({ platform: platforms[(round + k) % 3] }))
          const results = (await Promise.all(batch)).map(unwrap)
          results.forEach((r, k) => {
            const expected = platforms[(round + k) % 3]
            if (r?.mode !== 'preview' || r?.platform !== expected) throw new Error(`stress concurrent drift round ${round} item ${k}`)
          })
          calls += concurrency
        }
        const exportTool = ctx.tools.get('capyclaw_export_environment')
        if (!exportTool) throw new Error('capyclaw_export_environment missing during stress')
        const exportDir = path.dirname(config.stateFile)
        const snapshots = []
        for (let i = 0; i < 10; i++) {
          const out = path.join(exportDir, `stress-export-${i}.json`)
          await exportTool.execute({ outputPath: out })
          snapshots.push(fs.readFileSync(out, 'utf8'))
          fs.rmSync(out, { force: true })
          calls += 1
        }
        if (!snapshots.every((s) => s === snapshots[0])) throw new Error('stress exports were not byte-identical')
        const depsStressAfter = readDeps()
        if (depsBefore && JSON.stringify(depsBefore) !== JSON.stringify(depsStressAfter)) throw new Error('stress mutated profile dependencies')
        state.stress = { calls, iterations, concurrency, heapGrowthMB: +((process.memoryUsage().heapUsed - heapBefore) / 1048576).toFixed(2) }
        state.checks.push(`stress: ${calls} tool calls (${iterations * 2} sequential, ${concurrency * 5} concurrent, 10 exports) all consistent; exports byte-identical; profile unchanged`)
      }

      // Optional LIVE registry lifecycle: real network install -> upgrade -> remove
      // through the wizard HTTP API (pnpm under pluginManager). Only with config.live.
      if (config.live) {
        if (!call) {
          state.diagnostics.live = 'no-webServer-for-live'
        } else {
          const { name, installVersion, upgradeVersion } = config.live
          const liveDir = path.dirname(config.stateFile)
          const writeManifest = (file, obj) => { const p = path.join(liveDir, file); fs.writeFileSync(p, JSON.stringify(obj)); return p }
          const pollJob = async (id, timeoutMs) => {
            const deadline = Date.now() + timeoutMs
            let job
            while (Date.now() < deadline) {
              job = (await call(`jobs/${id}`)).body?.job
              if (job?.status === 'done' || job?.status === 'failed') return job
              await delay(500)
            }
            return job
          }
          const runApply = async (manifestPath, label) => {
            const scan = await call('scan', { manifestPath })
            const scanId = scan.body?.job?.id
            if (!scanId) throw new Error(`${label}: scan returned no job: ${JSON.stringify(scan.body).slice(0, 300)}`)
            const scanJob = await pollJob(scanId, 60000)
            if (scanJob?.status !== 'done') throw new Error(`${label}: scan not done: ${JSON.stringify(scanJob).slice(0, 400)}`)
            const apply = await call('apply', { scanId, exclude: [] })
            const applyId = apply.body?.job?.id
            if (!applyId) throw new Error(`${label}: apply returned no job: ${JSON.stringify(apply.body).slice(0, 300)}`)
            return pollJob(applyId, 240000)
          }
          const installedVersion = (pkg) => {
            try { return JSON.parse(fs.readFileSync(path.join(config.profileDir, 'node_modules', pkg, 'package.json'), 'utf8')).version } catch { return null }
          }
          const depSpec = (pkg) => {
            try { return JSON.parse(fs.readFileSync(path.join(config.profileDir, 'package.json'), 'utf8')).dependencies?.[pkg] ?? null } catch { return null }
          }
          state.diagnostics.live = {}

          const installJob = await runApply(writeManifest('live-install.json', { schemaVersion: 1, name: 'live-install', packages: [{ name, spec: `${name}@${installVersion}`, required: true }], bundles: [name], remove: [] }), 'install')
          const afterInstall = installedVersion(name)
          state.diagnostics.live.install = { job: installJob, installedVersion: afterInstall, dep: depSpec(name) }
          if (installJob?.status !== 'done' || installJob?.ok !== true || afterInstall !== installVersion) {
            throw new Error(`live install failed: job=${JSON.stringify(installJob).slice(0, 700)} installed=${afterInstall}`)
          }
          state.diagnostics.liveInstall = true
          state.checks.push(`live registry install: ${name}@${installVersion} installed + enabled via wizard (real pnpm/network)`)

          const upgradeJob = await runApply(writeManifest('live-upgrade.json', { schemaVersion: 1, name: 'live-upgrade', packages: [{ name, spec: `${name}@${upgradeVersion}`, required: true }], bundles: [name], remove: [] }), 'upgrade')
          const afterUpgrade = installedVersion(name)
          state.diagnostics.live.upgrade = { job: upgradeJob, installedVersion: afterUpgrade }
          if (upgradeJob?.status !== 'done' || upgradeJob?.ok !== true || afterUpgrade !== upgradeVersion) {
            throw new Error(`live upgrade failed: job=${JSON.stringify(upgradeJob).slice(0, 700)} installed=${afterUpgrade}`)
          }
          state.diagnostics.liveUpgrade = true
          state.checks.push(`live registry upgrade: ${name} ${installVersion} -> ${upgradeVersion} via updateBundle`)

          const removeJob = await runApply(writeManifest('live-remove.json', { schemaVersion: 1, name: 'live-remove', packages: [], bundles: [], remove: [name] }), 'remove')
          const afterRemove = installedVersion(name)
          state.diagnostics.live.remove = { job: removeJob, installedVersion: afterRemove, dep: depSpec(name) }
          if (removeJob?.status !== 'done' || removeJob?.ok !== true || afterRemove !== null) {
            throw new Error(`live remove failed: job=${JSON.stringify(removeJob).slice(0, 700)} installed=${afterRemove}`)
          }
          state.diagnostics.liveRemove = true
          state.checks.push(`live registry remove: ${name} removed via removeBundle; profile dependency gone`)
        }
      }

      // Optional FULL-ECOSYSTEM live assembly: apply the real shipped MANIFEST (all
      // pins) through the wizard HTTP API into the isolated profile, then prove the
      // result is idempotent (a rescan plans zero further changes). Only config.full.
      if (config.full) {
        if (!call) {
          state.diagnostics.full = 'no-webServer-for-full'
        } else {
          const fullDir = path.dirname(config.stateFile)
          const pollJob = async (id, timeoutMs, onProgress) => {
            const deadline = Date.now() + timeoutMs
            let job
            while (Date.now() < deadline) {
              job = (await call(`jobs/${id}`)).body?.job
              if (onProgress && job) onProgress(job)
              if (job?.status === 'done' || job?.status === 'failed') return job
              await delay(1000)
            }
            return job
          }
          state.diagnostics.full = { phase: 'repair' }
          save()
          // One-click repair (the dependency-manager flow): install every missing manifest
          // dependency, repair wrong versions, disable superseded leftovers, and bring up
          // enabled-but-not-live entries in ONE tracked job over real pnpm/network. Disabled
          // (user-turned-off) deps are never auto-enabled. No manifestPath => shipped MANIFEST.
          const repair = await call('repair', {})
          const repairId = repair.body?.job?.id
          if (!repairId) throw new Error(`full repair returned no job: ${JSON.stringify(repair.body).slice(0, 300)}`)
          const repairJob = await pollJob(repairId, 3300000, (job) => {
            state.diagnostics.full = { phase: 'repair', repairId, percent: job.percent, status: job.status, completed: job.completed, total: job.total }
            save()
          })
          const results = repairJob?.results || []
          const failed = results.filter((r) => !r.ok)
          state.diagnostics.full = {
            phase: 'done', repairId, status: repairJob?.status, ok: repairJob?.ok, percent: repairJob?.percent,
            total: results.length, okCount: results.filter((r) => r.ok).length,
            failed: failed.map((r) => ({ name: r.name, action: r.action, application: r.application, error: r.error, manual: r.manual })),
          }
          save()
          if (repairJob?.status !== 'done' || repairJob?.ok !== true) {
            throw new Error(`full repair did not complete ok: ${JSON.stringify(state.diagnostics.full).slice(0, 1500)}`)
          }
          // Operation log: the repair job must have recorded its manager outcomes (with full
          // diagnostics), retrievable via the log route filtered to this job — the copyable
          // evidence a user pastes for debugging instead of a truncated one-line error.
          const logRes = await call('log', { jobId: repairId, limit: 400 })
          const logEntries = logRes.body?.entries || []
          if (!logRes.body?.ok || !logEntries.length) throw new Error(`operation log empty for repair job ${repairId}: ${JSON.stringify(logRes.body).slice(0, 300)}`)
          if (!logEntries.every((e) => e.jobId === repairId)) throw new Error('log jobId filter leaked entries from other jobs')
          if (!logEntries.some((e) => e.name && e.action && typeof e.ok === 'boolean')) throw new Error('log entries missing name/action/ok fields')
          state.diagnostics.full.log = { entries: logEntries.length, file: logRes.body.file || null }
          save()
          state.checks.push(`operation log: ${logEntries.length} entries recorded for the repair job, retrievable via log?jobId (complete diagnostics for copy/paste debugging)`)
          // Every planned REGISTRY package must now be present at its exact pinned version.
          // Machine-local deps (the harness installs the workspace foundation/plugin-kit as
          // file: tarballs) are protected by the plugin and intentionally never replaced, so
          // they are exempt from the exact-pin check — mirroring the plugin's local-protection.
          const deps = (() => { try { return JSON.parse(fs.readFileSync(path.join(config.profileDir, 'package.json'), 'utf8')).dependencies || {} } catch { return {} } })()
          const manifestNow = unwrap(await manifestTool.execute({}))
          const expected = (manifestNow.packages || []).filter((p) => !p.platforms || p.platforms.includes('windows'))
          const missing = []
          const localExempt = []
          for (const p of expected) {
            const depSpec = deps[p.name]
            if (typeof depSpec === 'string' && /^(file|link|workspace):/.test(depSpec)) { localExempt.push({ name: p.name, dep: depSpec }); continue }
            const want = p.spec.slice(p.spec.lastIndexOf('@') + 1)
            let got = null
            try { got = JSON.parse(fs.readFileSync(path.join(config.profileDir, 'node_modules', p.name, 'package.json'), 'utf8')).version } catch { /* absent */ }
            if (got !== want || depSpec === undefined) missing.push({ name: p.name, want, got, dep: depSpec ?? null })
          }
          state.diagnostics.full.localExempt = localExempt
          state.diagnostics.full.missing = missing
          save()
          if (missing.length) throw new Error(`full assembly left ${missing.length} packages missing/mismatched: ${JSON.stringify(missing).slice(0, 1200)}`)
          // Dependency-manager end state: the manifest-driven health check must report
          // nothing left to install, repair, or enable after a successful one-click repair.
          const hFull = (await call('health')).body
          if (!hFull?.ok || hFull.source !== 'manifest') throw new Error(`post-repair health not manifest-driven: ${JSON.stringify(hFull).slice(0, 300)}`)
          state.diagnostics.full.health = { running: hFull.running.length, pending: (hFull.pending || []).length, disabled: hFull.disabled.length, missing: hFull.missing.length, mismatch: hFull.mismatch.length, needsRepair: hFull.needsRepair, livenessVerified: hFull.livenessVerified }
          save()
          if (hFull.needsRepair || hFull.missing.length || hFull.mismatch.length || hFull.disabled.length) {
            throw new Error(`post-repair health still needs repair: ${JSON.stringify(state.diagnostics.full.health)}`)
          }
          // "拉起运行" at scale: every repaired dependency is enabled; on the headless host (no
          // HMR) they are pending (enabled but not live). The activate route must process them
          // all and report restart-required honestly for each — never a false success.
          const pendingCount = (hFull.pending || []).length
          if (pendingCount > 0) {
            const actAll = await call('activate', { all: '1' })
            const actAllId = actAll.body?.job?.id
            if (!actAllId) throw new Error(`activate-all did not return a job: ${JSON.stringify(actAll.body)}`)
            const actAllJob = await pollJob(actAllId, 300000)
            if (!actAllJob || (actAllJob.status !== 'done' && actAllJob.status !== 'failed')) throw new Error(`activate-all job did not finish: ${JSON.stringify(actAllJob).slice(0, 300)}`)
            const ars = actAllJob.results || []
            if (ars.length !== pendingCount) throw new Error(`activate-all processed ${ars.length}, expected ${pendingCount}`)
            const allRestart = ars.every((r) => r.application === 'restart-required' && r.manual?.kind === 'restart')
            const allApplied = ars.every((r) => r.application === 'applied' && r.ok)
            if (!allRestart && !allApplied) throw new Error(`activate-all outcomes neither honest restart-required nor live: ${JSON.stringify(ars.slice(0, 3)).slice(0, 400)}`)
            state.diagnostics.full.activate = { count: ars.length, mode: allApplied ? 'applied' : 'restart-required', ok: true }
            state.checks.push(`activate (拉起运行) all ${ars.length} pending dependencies processed; headless reports restart-required honestly`)
          } else {
            state.diagnostics.full.activate = { count: 0, ok: true, note: 'all live (HMR); nothing pending to activate' }
          }
          save()
          // Idempotency: a fresh scan of the same manifest must plan zero mutations.
          const rescan = await call('scan', {})
          const rescanJob = await pollJob(rescan.body?.job?.id, 120000)
          const reActions = (rescanJob?.plan?.actions || rescanJob?.actions || []).filter((a) => a.action !== 'keep')
          state.diagnostics.full.rescanMutations = reActions.length
          save()
          if (rescanJob?.status !== 'done' || reActions.length !== 0) {
            throw new Error(`full assembly not idempotent: rescan planned ${reActions.length} mutations: ${JSON.stringify(reActions).slice(0, 800)}`)
          }
          state.diagnostics.fullAssembly = true
          state.checks.push(`full-ecosystem one-click repair: ${results.length} packages installed/repaired via the repair route (real pnpm/network), all present at exact pins, operation log recorded, health needsRepair=false, rescan plans 0 further changes`)
        }
      }

      state.status = 'ready'
      save()

      const deadline = Date.now() + 120000
      while (!fs.existsSync(config.stopFile)) {
        if (Date.now() > deadline) throw new Error('probe never received stop file')
        await delay(100)
      }
      state.status = 'cleaned'
      state.phases = ['start', 'stop']
      save()
      ctx.appExit(0)
    })().catch((error) => {
      state.status = 'failed'
      state.error = error.stack || String(error)
      save()
      ctx.appExit(1)
    })
  })

  return () => {
    try { unsubscribe() } catch { /* already disposed */ }
    try { if (typeof provideOff === 'function') provideOff() } catch { /* already disposed */ }
    try { server.close() } catch { /* already closed */ }
  }
}
