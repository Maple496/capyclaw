// Real-DSH inventory probe for @capyclaw/framework. Runs inside an isolated DSH_HOME.
// Read-only: it records what the real host actually loaded (plugin entries, bundle rows,
// routing cards, tool faces) into a state file, then exits cleanly on a stop file.
// All assertions live in the parent (verify-framework-dsh.mjs); the probe only reports.
import fs from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

export const name = 'capyclaw-framework-inventory-probe'
export const inject = ['appReady', 'appExit', 'pluginManager', 'tools']

const primitives = (value) => {
  const out = {}
  for (const [key, item] of Object.entries(value || {})) {
    if (item === null || ['string', 'number', 'boolean'].includes(typeof item)) out[key] = item
    else if (Array.isArray(item)) out[key] = item.filter((x) => x === null || ['string', 'number', 'boolean'].includes(typeof x))
  }
  return out
}

const unwrap = (result) => {
  const fromContent = (content) => {
    if (!Array.isArray(content)) return null
    const text = content.find((c) => c && c.type === 'text')
    if (!text) return null
    try { return JSON.parse(text.text) } catch { return null }
  }
  if (Array.isArray(result)) return fromContent(result) ?? result
  if (result && Array.isArray(result.content)) return fromContent(result.content) ?? result
  return result
}

export async function apply(ctx, config) {
  const state = { status: 'activating', pid: process.pid, phase: config.phase, checks: [], diagnostics: {} }
  const startedAt = Date.now()
  // Diagnostic only: plugins guard their own registrations and swallow register errors. Recording what the
  // shared tools service rejects (if the probe activates before them) is the only way to see a silent loss.
  state.regErrors = []
  try {
    const proto = Object.getPrototypeOf(ctx.tools)
    const original = proto.register
    proto.register = function patched(...args) {
      try { return original.apply(this, args) }
      catch (error) { state.regErrors.push({ name: args[0]?.name, message: error.message }); throw error }
    }
  } catch { /* not patchable: diagnostics simply stay empty */ }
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
  const fail = (error) => { state.status = 'failed'; state.error = error.stack || String(error); save(); ctx.appExit(1) }

  const unsubscribe = ctx.appReady.onReady(() => {
    void (async () => {
      try {
        // Give late registrations (tool faces, routing cards) time to settle: wait until the tool list
        // stops changing (or settleMaxMs passes). A fixed nap proved too short on a cold start.
        const listNames = () => {
          const lister = ['definitions', 'list', 'listTools', 'all', 'entries', 'names'].find((key) => typeof tools?.[key] === 'function')
          if (!lister) return []
          try {
            const listed = tools[lister]()
            const items = Array.isArray(listed) ? listed : (listed?.tools || listed?.items || Object.values(listed || {}))
            state.diagnostics.listingShape = `${lister}:${Array.isArray(listed) ? 'array' : typeof listed}${listed && !Array.isArray(listed) && typeof listed[Symbol.iterator] === 'function' ? ':iterable' : ''}`
            return items.map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean).sort()
          } catch (error) { state.diagnostics.listingError = error.message; return [] }
        }
        const tools = ctx.tools
        const snapshotKnown = () => Object.fromEntries((config.knownTools || []).map((n) => [n, Boolean(tools?.get?.(n))]))
        let names = listNames(), seen = `${names.join('\n')}|${Object.values(snapshotKnown()).join()}`, stableSince = Date.now()
        for (const settleMaxMs = config.settleMaxMs || 15000; Date.now() < startedAt + settleMaxMs;) {
          await delay(500)
          const next = `${listNames().join('\n')}|${Object.values(snapshotKnown()).join()}`
          if (next !== seen) { seen = next; stableSince = Date.now() }
          if (Date.now() - stableSince >= 1500) break
        }
        state.diagnostics.toolSettleMs = Date.now() - startedAt
        const d = state.diagnostics
        d.manager = Boolean(ctx.pluginManager)
        if (!ctx.pluginManager) throw new Error('pluginManager service unavailable in real host')

        const plugins = await ctx.pluginManager.listPlugins()
        d.plugins = (Array.isArray(plugins) ? plugins : []).map((p) => ({ ...primitives(p), keys: Object.keys(p || {}) }))
        const bundles = await ctx.pluginManager.listBundles()
        d.bundles = (Array.isArray(bundles) ? bundles : []).map((b) => ({ ...primitives(b), rows: (Array.isArray(b?.rows) ? b.rows : []).map((r) => ({ ...primitives(r), keys: Object.keys(r || {}) })) }))

        // Routing cards: the single source of truth is the live toolHost's mode-gate map.
        let host = null
        try { host = typeof ctx.get === 'function' ? ctx.get('toolHost') : null } catch { /* other branch */ }
        if (!host) try { host = ctx.toolHost } catch { /* undeclared */ }
        d.toolHost = { present: Boolean(host), serviceKeys: host ? Object.keys(host) : [] }
        if (host?.modeGate && typeof host.modeGate.routingList === 'function') {
          // routingList() answers flat cards ({ domain, ...card }); tolerate [domain, card] pairs too.
          d.toolHost.routings = host.modeGate.routingList().map((item) => {
            const [domain, card] = Array.isArray(item) ? item : [item.domain, item]
            return { domain, title: card?.title, triggers: Array.isArray(card?.triggers) ? card.triggers.length : Object.keys(card?.triggers || {}).length, entryTools: card?.entryTools || [] }
          })
        }

        // Tool faces: whatever listing API this host offers, plus the known entry tools.
        d.toolNames = listNames()
        // Presence = listed in the host's tool registry. (`get` alone proved scope-dependent from this probe's
        // fork: it hid capyclaw_health while the registry listed it.)
        const listed = new Set(d.toolNames)
        d.knownTools = Object.fromEntries((config.knownTools || []).map((n) => [n, listed.size ? listed.has(n) : Boolean(tools?.get?.(n))]))
        const describe = (n) => { try { const t = tools.get(n); return t ? Object.keys(t).join(',') : String(t) } catch (error) { return `throws ${error.message}` } }
        d.getProbe = Object.fromEntries((config.knownTools || []).filter((n) => listed.has(n)).map((n) => [n, describe(n)]))

        // A real call through the framework's own member proves the face answers.
        if (config.callTool && tools?.get?.(config.callTool)) {
          try { d.toolCall = { name: config.callTool, result: unwrap(await tools.get(config.callTool).execute({})) } }
          catch (error) { d.toolCall = { name: config.callTool, error: error.message } }
        }
        state.status = 'ready'
        save()

        const deadline = Date.now() + (config.stopTimeoutMs || 120000)
        while (!fs.existsSync(config.stopFile)) {
          if (Date.now() > deadline) throw new Error('probe never received stop file')
          await delay(100)
        }
        state.status = 'cleaned'
        state.phases = ['start', 'stop']
        save()
        ctx.appExit(0)
      } catch (error) { fail(error) }
    })()
  })

  return () => { try { unsubscribe() } catch { /* already disposed */ } }
}
