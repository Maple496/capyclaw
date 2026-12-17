/** Descriptor loader: synchronous validation/mount, observable asynchronous readiness and cleanup. */
import { ABI_MAJOR, getInterfaceKind } from './kinds.mjs'
import { validateInterface } from './validate.mjs'
import { AbiError, ERROR_CODES, toAbiError } from './errors.mjs'
import { satisfies, isValidRange } from './version.mjs'

const thenable = (value) => value && typeof value.then === 'function'

/** Run in order, retaining immediate effects when all operations are synchronous. */
function sequence(items, operation) {
  let pending
  for (const item of items) {
    if (pending) pending = pending.then(() => operation(item))
    else {
      const result = operation(item)
      if (thenable(result)) pending = Promise.resolve(result)
    }
  }
  return pending
}

/* 重新挂载时等待旧实例 unloading 的上限（见 mount 的「排队挂载」分支）。
 * 正常 dispose 是毫秒级；超过这个界限就认为旧实例挂死了，继续挂新的并留警告。 */
const DISPOSE_GATE_MS = 5000

export function createLoader({ adapters = {}, capabilities = {}, log = null, abiMajor = ABI_MAJOR } = {}) {
  const capabilityMap = () => (typeof capabilities === 'function' ? capabilities() : capabilities)
  const plugins = new Map()
  const uniques = new Map()
  const providers = new Map()
  /* 失败按插件 name 键控：同一插件重试成功后清除旧失败，健康检查不再永久红。
   * 旧实现是只增数组，一次瞬时失败就让 failures.length===0 的断言永远失败。 */
  const failures = new Map()
  let shuttingDown = false
  let shutdown

  function error(code, message, detail = {}) {
    return new AbiError(code, message, detail)
  }

  function capture(reason, plugin, kind, phase) {
    const normalized = toAbiError(reason, ERROR_CODES.E_ADAPTER_THREW, { plugin, kind, phase })
    normalized.detail = { ...normalized.detail, plugin, kind, phase }
    failures.set(plugin, normalized)
    log?.error?.(`[foundation] ${normalized.message}`)
    return normalized
  }

  function adapterOf(kind) {
    const adapter = adapters[kind]
    if (!adapter || typeof adapter.compile !== 'function') {
      throw error(ERROR_CODES.E_KIND_UNAVAILABLE, `接口 ${kind} 已定义但内核没有注册适配器`, { kind })
    }
    return adapter
  }

  function capability(name) {
    const native = capabilityMap()[name]
    if (native) return native
    const owners = providers.get(name)
    return owners?.values().next().value?.version || null
  }

  function capabilityView() {
    const view = { ...capabilityMap() }
    for (const name of providers.keys()) view[name] ??= capability(name)
    return view
  }

  function removeProvides(record) {
    for (const offered of record.spec.provides) {
      const owners = providers.get(offered.name)
      owners?.delete(record)
      if (!owners?.size) providers.delete(offered.name)
    }
  }

  function publishProvides(record) {
    for (const offered of record.spec.provides) {
      if (!providers.has(offered.name)) providers.set(offered.name, new Map())
      providers.get(offered.name).set(record, { version: offered.range })
    }
  }

  function releaseClaims(record) {
    for (const key of record.claims) {
      if (uniques.get(key) === record) uniques.delete(key)
    }
  }

  function cleanup(record) {
    if (record.cleanupStarted) return record.cleanupResult || record.cleanupTask
    record.cleanupStarted = true
    let settle
    record.cleanupTask = new Promise((resolve) => { settle = resolve })
    const clean = sequence([...record.entries].reverse(), (entry) => {
      try {
        const result = entry.instance.dispose?.()
        if (thenable(result)) {
          return Promise.resolve(result).catch((reason) => {
            record.cleanupErrors.push(capture(reason, record.spec.name, entry.impl.kind, 'dispose'))
          })
        }
      } catch (reason) {
        record.cleanupErrors.push(capture(reason, record.spec.name, entry.impl.kind, 'dispose'))
      }
    })
    const done = () => {
      record.resourcesReleased = record.cleanupErrors.length === 0
      if (record.resourcesReleased) releaseClaims(record)
      record.cleanupResult = { ok: record.resourcesReleased, errors: [...record.cleanupErrors] }
      settle(record.cleanupResult)
      return record.cleanupResult
    }
    if (thenable(clean)) {
      /* done 必达：即便清理序列意外 reject，也要结算 cleanupTask，避免挂起。 */
      clean.then(done, done)
      return record.cleanupTask
    }
    return done()
  }

  function disposeRecord(record) {
    if (record.disposal) return record.disposal
    let settle
    // Publish the task before abort/cleanup callbacks; either can reenter disposal.
    record.disposal = new Promise((resolve) => { settle = resolve })
    record.stopRequested = true
    record.controller.abort()
    record.status = 'disposing'
    removeProvides(record)
    const finish = () => {
      const result = cleanup(record)
      const complete = (outcome) => {
        record.status = outcome.ok ? 'disposed' : 'failed'
        if (outcome.ok && plugins.get(record.spec.name) === record) plugins.delete(record.spec.name)
        return outcome
      }
      return thenable(result) ? result.then(complete) : complete(result)
    }
    // An in-flight start must settle before stop, otherwise resources could reappear after unload.
    const result = record.inStart ? record.startSettled.then(finish) : finish()
    /* settle 必达：result 一旦 reject（如 startSettled 链意外抛错），旧 .then(settle)
     * 不会执行 → disposal 永久挂起 + unhandledRejection。这里补 rejection 分支。 */
    Promise.resolve(result).then(settle, (reason) => {
      record.status = 'failed'
      settle({ ok: false, errors: [toAbiError(reason, ERROR_CODES.E_ADAPTER_THREW, { plugin: record.spec.name, phase: 'dispose' })] })
    })
    return record.disposal
  }

  function mount(spec, config = {}, context = {}) {
    if (shuttingDown) throw error('E_KERNEL_CLOSED', '内核已关闭，不能挂载插件')
    if (!spec || spec.kind !== 'plugin' || !Array.isArray(spec.implements)
      || !Array.isArray(spec.requires) || !Array.isArray(spec.provides)) {
      throw error(ERROR_CODES.E_PLUGIN_SHAPE, 'mount 需要 definePlugin 产出的插件描述符')
    }
    if (spec.apiVersion !== abiMajor) {
      throw error(ERROR_CODES.E_ABI_MISMATCH, `插件 ${spec.name} 声明 ABI v${spec.apiVersion}，内核为 v${abiMajor}`)
    }
    const previous = plugins.get(spec.name)
    /* 「上一次卸载还没走完」不是「已挂载」：dispose 是异步的（关服务器、断订阅），
     * 而宿主热重载是「停了马上再挂」。旧实现一律抛 E_DUP_PLUGIN，于是快速 toggle 一次
     * 就留下僵尸名字，插件再也起不来——只能再由人 toggle 一次它自己（2026-11-27 实测：
     * canvas-workbench 404，而 health 仍报 running）。
     * 现在把这种情况当成「排队」：新记录先建立，start/publish 挂到旧 disposal 之后，
     * 顺序仍然是「旧的收干净 → 新的才对外」，不会两条实例抢同一个路由前缀。 */
    const displacing = previous && previous.status === 'disposing' && previous.disposal ? previous.disposal : null
    if (previous && previous.status !== 'disposed' && previous.status !== 'failed' && !displacing) {
      throw error(ERROR_CODES.E_DUP_PLUGIN, `插件 ${spec.name} 已挂载`)
    }
    if (previous && !displacing) {
      // 上一次卸载没走完（宿主没登记 disposer，或清理失败）时，残留记录会一直占着 name。
      // 这里摘掉它并尽力回收，否则「关掉插件再启用」会永久失败在 E_DUP_PLUGIN。
      plugins.delete(spec.name)
      void previous.handle?.dispose?.()
    }
    /* 非法范围单独报 E_SCHEMA：旧实现把「range 写错」和「能力真缺」都归成
     * E_CAP_MISSING「能力不可用」，误导排障。先区分两者。 */
    const badRanges = spec.requires.filter((need) => need.name.startsWith('os.') && !isValidRange(need.range))
    if (badRanges.length) {
      throw error(ERROR_CODES.E_SCHEMA, `插件 ${spec.name} 能力范围非法：${badRanges.map((r) => r.raw).join(', ')}`,
        { plugin: spec.name, invalid: badRanges })
    }
    const missing = spec.requires.filter((need) => need.name.startsWith('os.')
      && !satisfies(capabilityMap()[need.name] || '', need.range))
    if (missing.length) {
      throw error(ERROR_CODES.E_CAP_MISSING, `插件 ${spec.name} 需要的能力不可用：${missing.map((r) => r.raw).join(', ')}`,
        { plugin: spec.name, missing })
    }
    const claims = []
    for (const impl of spec.implements) {
      const { definition, errors } = validateInterface(impl)
      if (!definition) throw error(ERROR_CODES.E_KIND_UNKNOWN, `未知接口种类 ${impl?.kind}`)
      if (errors.length) throw error(ERROR_CODES.E_SCHEMA, `${impl.kind} 描述符非法：${errors.join('；')}`)
      adapterOf(impl.kind)
      if (definition.unique) {
        const key = definition.uniqueBy ? `${impl.kind}:${impl[definition.uniqueBy]}` : impl.kind
        const owner = uniques.get(key)
        /* displacing：旧实例正在异步卸载，唯一性占用要等它 cleanup 完成才释放；
         * 而新记录已排队等旧 disposal 之后才 start/publish。此时允许新记录预占同名
         * key——旧 cleanup 的 releaseClaims 只在 owner 仍是自己时才删，不会误删新 claim。 */
        const displacedByPrevious = !!(displacing && owner === previous)
        if ((owner && !displacedByPrevious) || claims.includes(key)) {
          throw error(ERROR_CODES.E_DUP_INTERFACE, `接口 ${key} 已被占用`, { key })
        }
        claims.push(key)
      }
    }
    for (const offered of spec.provides) {
      if (offered.name.startsWith('os.') || Object.hasOwn(capabilityMap(), offered.name)) {
        throw error('E_CAP_RESERVED', `应用不能提供宿主保留能力 ${offered.name}`)
      }
      const conflicting = [...plugins.values()].find((record) => !record.resourcesReleased && record.status !== 'disposed'
        && record.spec.provides.some((item) => item.name === offered.name && item.range !== offered.range))
      if (conflicting) throw error('E_CAP_CONFLICT', `能力 ${offered.name} 的提供版本冲突`, { owner: conflicting.spec.name })
    }

    const record = {
      spec, claims, entries: [], controller: new AbortController(), status: 'starting',
      stopRequested: false, inStart: false, cleanupStarted: false, cleanupErrors: [], startError: null,
    }
    for (const key of claims) uniques.set(key, record)
    try {
      for (const impl of spec.implements) {
        const instance = adapterOf(impl.kind).compile(impl, {
          spec, config, context, log, loader: api, signal: record.controller.signal,
        })
        if (thenable(instance)) throw error(ERROR_CODES.E_PLUGIN_SHAPE, 'compile 必须同步返回资源实例')
        record.entries.push({ impl, instance: instance || {} })
      }
    } catch (reason) {
      const normalized = toAbiError(reason, ERROR_CODES.E_ADAPTER_THREW, { plugin: spec.name, phase: 'compile' })
      removeProvides(record)
      record.status = 'failed'
      record.startSettled = Promise.resolve()
      record.ready = record.startSettled
      // Reserve before invoking user cleanup: a disposer may initiate global shutdown.
      plugins.set(spec.name, record)
      const rollback = cleanup(record)
      const finishRollback = (result) => {
        if (result.ok && plugins.get(spec.name) === record) plugins.delete(spec.name)
      }
      if (thenable(rollback)) rollback.then(finishRollback)
      else finishRollback(rollback)
      throw normalized
    }
    plugins.set(spec.name, record)
    // Sync-only interfaces are operational after compilation, preserving existing skill registration behavior.
    const hasStart = record.entries.some((entry) => typeof entry.instance.start === 'function')
    /* 只有「平稳路径」才在编译后同步对外发布；排队挂载（旧实例还在卸载）时不能先发布。 */
    if (!hasStart && !displacing) {
      record.status = 'ready'
      failures.delete(spec.name)
      publishProvides(record)
    }
    /* 排队挂载时不能先对外发布：旧实例还没收完（可能正占着同一个路由前缀）。
     * 等待设上限——正常 dispose 是毫秒级；真挂死的 dispose 以前会立刻抛 E_DUP_PLUGIN
     * （清晰失败），现在不能变成「新实例永远起不来」，超时后继续并留一条警告。 */
    const waitDisposal = displacing
      ? Promise.race([
        displacing.then(() => 'done', () => 'done'),
        new Promise((settle) => { const timer = setTimeout(() => settle('timeout'), DISPOSE_GATE_MS); timer.unref?.() }),
      ])
      : Promise.resolve('ready')
    record.startSettled = waitDisposal.then(async (gate) => {
      if (gate === 'timeout') {
        try { log?.warn?.(`插件 ${spec.name} 的旧实例卸载超时（${DISPOSE_GATE_MS}ms），已继续挂载新实例`) } catch { /* log 不许反噬 */ }
      }
      if (record.stopRequested) return
      if (!hasStart) {
        if (displacing) {
          record.status = 'ready'
          failures.delete(spec.name)
          publishProvides(record)
        }
        return
      }
      record.inStart = true
      try {
        for (const entry of record.entries) {
          if (record.stopRequested) break
          if (typeof entry.instance.start === 'function') {
            try {
              await entry.instance.start({ signal: record.controller.signal })
            } catch (reason) {
              record.startError = capture(reason, spec.name, entry.impl.kind, 'start')
              break
            }
          }
        }
      } finally {
        record.inStart = false
      }
    })
    record.ready = record.startSettled.then(async () => {
      if (record.stopRequested) return
      if (record.startError) {
        record.status = 'failed'
        removeProvides(record)
        await cleanup(record)
        // 启动失败的记录必须让出 name，否则重试挂载永远撞 E_DUP_PLUGIN。
        if (plugins.get(spec.name) === record) plugins.delete(spec.name)
      } else {
        record.status = 'ready'
        failures.delete(spec.name)
        publishProvides(record)
      }
    })
    const handle = {
      name: spec.name, spec, interfaces: record.entries.map((entry) => entry.impl.kind),
      ready: record.ready,
      get status() { return record.status },
      async result() {
        await record.ready
        return { ok: record.status === 'ready', status: record.status, error: record.startError, cleanupErrors: [...record.cleanupErrors] }
      },
      async waitUntilReady() {
        const result = await handle.result()
        if (!result.ok) throw result.error || error('E_NOT_READY', `插件 ${spec.name} 未就绪（${result.status}）`)
        return handle
      },
      dispose: () => disposeRecord(record),
    }
    record.handle = handle
    return handle
  }

  function unresolved() {
    const out = []
    for (const { spec } of plugins.values()) {
      for (const need of spec.requires) {
        const actual = capability(need.name)
        if (actual && satisfies(actual, need.range)) continue
        out.push({ plugin: spec.name, capability: need.name, range: need.range,
          actual, reason: actual ? 'incompatible' : 'missing' })
      }
    }
    return out
  }

  function report() {
    return {
      abiVersion: abiMajor,
      plugins: [...plugins.values()].map((record) => ({
        name: record.spec.name, status: record.status,
        interfaces: record.entries.map((entry) => entry.impl.kind),
        requires: record.spec.requires.map((r) => r.raw), provides: record.spec.provides.map((p) => p.raw),
      })),
      capabilities: capabilityView(), unresolved: unresolved(),
      failures: [...failures.values()].map((reason) => ({ code: reason.code, message: reason.message, detail: reason.detail })),
    }
  }

  function disposeAll() {
    if (shutdown) return shutdown
    shuttingDown = true
    const records = [...plugins.values()].reverse()
    // Stop every pending start now, not after a preceding plugin's async cleanup.
    for (const record of records) {
      record.stopRequested = true
      record.controller.abort()
    }
    const pending = sequence(records, (record) => disposeRecord(record))
    shutdown = Promise.resolve(pending).then(() => ({ ok: ![...plugins.values()].some((r) => r.cleanupErrors.length) }))
    return shutdown
  }

  /**
   * 显式强制释放出口（运维/HMR 用）：dispose 失败时「保留所有权」是有意设计，
   * 但一次清理失败会把 name/unique 永久锁死，重挂永远撞 E_DUP_INTERFACE。
   * 这里提供一个人工出口：释放 name/unique/provides 占用，让重挂得以进行。
   * 它**不假装资源已清理**——cleanupErrors 原样保留并返回，调用方须知情。
   */
  function forceRelease(name) {
    const record = plugins.get(name)
    if (!record) return { ok: false, reason: 'no-record' }
    releaseClaims(record)
    removeProvides(record)
    record.resourcesReleased = true
    record.status = 'disposed'
    plugins.delete(name)
    failures.delete(name)
    return { ok: true, forced: true, cleanupErrors: [...record.cleanupErrors] }
  }

  const api = Object.freeze({ mount, report, capability, disposeAll, forceRelease, get size() { return plugins.size } })
  return api
}
