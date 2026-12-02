import { randomUUID } from 'node:crypto'

/**
 * In-memory job engine for the setup wizard. A scan produces a plan; an apply
 * consumes a completed scan (server-side consent binding) and reports per-item
 * progress. Jobs launch asynchronously and are polled by id; only one apply runs
 * at a time. Jobs are pruned to the last `maxJobs`.
 */
export function createJobEngine({ runScan, runApply, runEnable, runActivate, runRepair, runSelfUpdate, cancelInstall, maxJobs = 20 }) {
  const jobs = new Map()
  const order = []
  let running = null

  function remember(job) {
    jobs.set(job.id, job)
    order.push(job.id)
    while (order.length > maxJobs) jobs.delete(order.shift())
  }

  function publicJob(job) {
    return job ? { ...job, items: job.items ? { ...job.items } : undefined } : null
  }

  function get(id) { return publicJob(jobs.get(id)) }
  function list() { return order.map((id) => publicJob(jobs.get(id))).filter(Boolean) }

  // Some progress sources report a long-running phase without a per-item terminal event: the
  // profile shield streams begin/disabled/restored while it works, and its item never leaves
  // `running`. Left alone that row keeps reading "quarantining" after the job says done — a
  // finished job that still looks busy. Settle whatever is left when the job ends.
  function settleItems(job, ok) {
    if (!job?.items) return
    let settled = 0
    for (const item of Object.values(job.items)) {
      if (item.state !== 'running' && item.state !== 'pending') continue
      item.state = ok ? 'done' : 'failed'
      item.phase = null
      if (!ok && !item.error) item.error = 'the job stopped before this step finished'
      settled += 1
    }
    if (!settled) return
    const finished = Object.values(job.items).filter((item) => item.state === 'done' || item.state === 'failed' || item.state === 'skipped').length
    job.completed = finished
    if (job.total) job.percent = 100
  }

  function startScan(opts = {}) {
    const job = { id: randomUUID(), kind: 'scan', status: 'running', phase: 'scanning', percent: 0, createdAt: Date.now() }
    remember(job)
    ;(async () => {
      try {
        const plan = await runScan(opts)
        job.plan = plan
        job.status = 'done'
        job.phase = 'ready'
        job.percent = 100
        settleItems(job, job.ok)
        job.finishedAt = Date.now()
      } catch (error) {
        job.status = 'failed'
        job.phase = 'error'
        job.error = String(error?.message || error)
        settleItems(job, job.ok)
        job.finishedAt = Date.now()
      }
    })()
    return publicJob(job)
  }

  function startApply({ scanId, allowVersionChange = true, exclude = [] } = {}) {
    const scan = jobs.get(scanId)
    if (!scan || scan.kind !== 'scan' || scan.status !== 'done' || !scan.plan) {
      throw new Error('A completed scan is required before applying')
    }
    if (running) throw new Error('Another apply is already running')
    const plan = scan.plan
    const excluded = new Set(Array.isArray(exclude) ? exclude : [])
    // allowVersionChange=false is a real gate, not a label: version-change actions
    // become 'keep' so the executor never replaces an installed version without it.
    const filteredPlan = {
      ...plan,
      actions: plan.actions
        .map((a) => (a.action === 'version-change' && !allowVersionChange ? { ...a, action: 'keep' } : a))
        .filter((a) => a.action === 'keep' || !excluded.has(a.name)),
    }
    const actionable = filteredPlan.actions.filter((a) => a.action !== 'keep')
    const total = Math.max(1, actionable.length + (plan.manifest?.bundles?.length || 0))
    const items = {}
    for (const a of actionable) items[a.name] = { name: a.name, action: a.action, state: 'pending', phase: null }
    const requestId = randomUUID()
    const job = {
      id: randomUUID(), kind: 'apply', status: 'running', phase: 'preparing', percent: 0,
      createdAt: Date.now(), scanId, requestId, items, total, completed: 0, allowVersionChange, exclude: [...excluded],
    }
    remember(job)
    running = { jobId: job.id, requestId }
    let completed = 0
    const onProgress = (ev) => {
      const it = items[ev.name] || (items[ev.name] = { name: ev.name, action: ev.action, state: 'pending' })
      if (ev.action) it.action = ev.action
      it.state = ev.state
      it.phase = ev.phase ?? null
      if (ev.error) it.error = ev.error
      if (ev.application) it.application = ev.application
      if (ev.state === 'done' || ev.state === 'failed') {
        completed += 1
        job.completed = completed
        job.percent = Math.min(99, Math.round((completed / total) * 100))
      }
      if (ev.state === 'running') job.phase = ev.phase || 'working'
    }
    ;(async () => {
      try {
        const results = await runApply(filteredPlan, { onProgress, requestId, allowVersionChange, jobId: job.id })
        job.results = results
        const ok = results.every((r) => r.ok)
        job.ok = ok
        job.status = ok ? 'done' : 'failed'
        job.phase = ok ? 'done' : 'error'
        job.percent = 100
        job.restartRequired = results.some((r) => r.restartRequired === true || r.application === 'restart-required')
        settleItems(job, job.ok)
        job.finishedAt = Date.now()
      } catch (error) {
        job.ok = false
        job.status = 'failed'
        job.phase = 'error'
        job.error = String(error?.message || error)
        job.percent = 100
        settleItems(job, job.ok)
        job.finishedAt = Date.now()
      } finally {
        running = null
      }
    })()
    return publicJob(job)
  }

  async function cancel(jobId) {
    const job = jobs.get(jobId)
    if (!job || (job.kind !== 'apply' && job.kind !== 'repair') || job.status !== 'running' || !cancelInstall) return { status: 'not-running' }
    const result = await cancelInstall(job.requestId)
    return result || { status: 'not-running' }
  }

  // Bulk/single enable of already-installed bundles. Unlike apply, enable needs no prior
  // scan and no network: the host resolves the target names (a explicit list, or "all
  // disabled" from a health check) and this job reports per-item progress as each bundle
  // is selected. Only one mutation job (apply or enable) runs at a time.
  function startEnable({ names = [] } = {}) {
    if (running) throw new Error('Another apply is already running')
    if (typeof runEnable !== 'function') throw new Error('Enable is not available')
    const targets = [...new Set((Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && n.length > 0))]
    if (targets.length === 0) throw new Error('No bundles to enable')
    const total = targets.length
    const items = {}
    for (const name of targets) items[name] = { name, action: 'enable', state: 'pending', phase: null }
    const job = {
      id: randomUUID(), kind: 'enable', status: 'running', phase: 'enabling', percent: 0,
      createdAt: Date.now(), items, total, completed: 0,
    }
    remember(job)
    running = { jobId: job.id, requestId: null }
    let completed = 0
    const onProgress = (ev) => {
      const it = items[ev.name] || (items[ev.name] = { name: ev.name, action: 'enable', state: 'pending' })
      it.state = ev.state
      it.phase = ev.phase ?? null
      if (ev.error) it.error = ev.error
      if (ev.application) it.application = ev.application
      if (ev.state === 'done' || ev.state === 'failed') {
        completed += 1
        job.completed = completed
        job.percent = Math.min(99, Math.round((completed / total) * 100))
      }
    }
    ;(async () => {
      try {
        const results = await runEnable(targets, { onProgress, jobId: job.id })
        job.results = results
        const ok = results.every((r) => r.ok)
        job.ok = ok
        job.status = ok ? 'done' : 'failed'
        job.phase = ok ? 'done' : 'error'
        job.percent = 100
        job.restartRequired = results.some((r) => r.restartRequired === true || r.application === 'restart-required')
        settleItems(job, job.ok)
        job.finishedAt = Date.now()
      } catch (error) {
        job.ok = false
        job.status = 'failed'
        job.phase = 'error'
        job.error = String(error?.message || error)
        job.percent = 100
        settleItems(job, job.ok)
        job.finishedAt = Date.now()
      } finally {
        running = null
      }
    })()
    return publicJob(job)
  }

  // One-click dependency repair: install missing manifest deps + repair wrong versions, then
  // enable anything installed-but-disabled, as a single progress job. The runner reports the
  // real total via setTotal once it knows how many installs + enables are needed. Shares the
  // single-mutation mutex with apply/enable; cancel works on the install phase via requestId.
  function startRepair({ allowVersionChange = true, confirmDisable = [], cleanStale = false, stopProcesses = false, quarantine = true } = {}) {
    if (running) throw new Error('Another apply is already running')
    if (typeof runRepair !== 'function') throw new Error('Repair is not available')
    const requestId = randomUUID()
    const items = {}
    const job = {
      id: randomUUID(), kind: 'repair', status: 'running', phase: 'preparing', percent: 0,
      createdAt: Date.now(), requestId, items, total: 1, completed: 0, allowVersionChange,
    }
    remember(job)
    running = { jobId: job.id, requestId }
    let completed = 0
    const setTotal = (n) => { job.total = Math.max(1, Number(n) || 1) }
    const onProgress = (ev) => {
      const it = items[ev.name] || (items[ev.name] = { name: ev.name, action: ev.action, state: 'pending' })
      if (ev.action) it.action = ev.action
      it.state = ev.state
      it.phase = ev.phase ?? null
      if (ev.error) it.error = ev.error
      if (ev.application) it.application = ev.application
      if (ev.state === 'done' || ev.state === 'failed') {
        completed += 1
        job.completed = completed
        job.percent = Math.min(99, Math.round((completed / job.total) * 100))
      }
      if (ev.state === 'running') job.phase = ev.phase || 'working'
    }
    ;(async () => {
      try {
        const results = await runRepair({ onProgress, requestId, allowVersionChange, setTotal, jobId: job.id, confirmDisable: Array.isArray(confirmDisable) ? confirmDisable.filter((n) => typeof n === 'string' && n) : [], cleanStale: Boolean(cleanStale), stopProcesses: Boolean(stopProcesses), quarantine: quarantine !== false })
        job.results = results
        const ok = results.length > 0 ? results.every((r) => r.ok) : true
        job.ok = ok
        job.status = ok ? 'done' : 'failed'
        job.phase = ok ? 'done' : 'error'
        job.percent = 100
        job.restartRequired = results.some((r) => r.restartRequired === true || r.application === 'restart-required')
        settleItems(job, job.ok)
        job.finishedAt = Date.now()
      } catch (error) {
        job.ok = false
        job.status = 'failed'
        job.phase = 'error'
        job.error = String(error?.message || error)
        job.percent = 100
        settleItems(job, job.ok)
        job.finishedAt = Date.now()
      } finally {
        running = null
      }
    })()
    return publicJob(job)
  }

  // Self-update of the manager's own bundle. Single-item progress job sharing the
  // single-mutation mutex. NOT cancellable: cancelling mid remove+install would leave
  // the manager half-uninstalled. Completion is also persisted to a marker file by the
  // runner (see executeSelfUpdate) because this fiber is disposed during the update;
  // the client detects completion via the `state` route, not this (short-lived) job id.
  function startSelfUpdate({ version, cleanStale = false, stopProcesses = false, quarantine = true } = {}) {
    if (running) throw new Error('Another apply is already running')
    if (typeof runSelfUpdate !== 'function') throw new Error('Self-update is not available')
    if (!version || typeof version !== 'string') throw new Error('A target version is required')
    const requestId = randomUUID()
    const items = { self: { name: 'capyclaw', action: 'version-change', state: 'pending', phase: null } }
    const job = {
      id: randomUUID(), kind: 'self-update', status: 'running', phase: 'updating', percent: 0,
      createdAt: Date.now(), requestId, items, total: 1, completed: 0, version,
    }
    remember(job)
    running = { jobId: job.id, requestId }
    const onProgress = (ev) => {
      const it = items.self
      it.state = ev.state
      it.phase = ev.phase ?? null
      if (ev.error) it.error = ev.error
      if (ev.application) it.application = ev.application
      if (ev.state === 'done' || ev.state === 'failed') {
        job.completed = 1
        job.percent = 99
      }
      if (ev.state === 'running') job.phase = ev.phase || 'updating'
    }
    ;(async () => {
      try {
        const results = await runSelfUpdate({ version, onProgress, requestId, jobId: job.id, cleanStale: Boolean(cleanStale), stopProcesses: Boolean(stopProcesses), quarantine: quarantine !== false })
        job.results = results
        const ok = results.length > 0 ? results.every((r) => r.ok) : false
        job.ok = ok
        job.status = ok ? 'done' : 'failed'
        job.phase = ok ? 'done' : 'error'
        job.percent = 100
        job.restartRequired = results.some((r) => r.restartRequired === true || r.application === 'restart-required')
        settleItems(job, job.ok)
        job.finishedAt = Date.now()
      } catch (error) {
        job.ok = false
        job.status = 'failed'
        job.phase = 'error'
        job.error = String(error?.message || error)
        job.percent = 100
        settleItems(job, job.ok)
        job.finishedAt = Date.now()
      } finally {
        running = null
      }
    })()
    return publicJob(job)
  }

  // Bring up dependencies that are enabled but not actually running (fiber not active).
  // Like enable, this needs no prior scan and no network; the host resolves the target names
  // (an explicit list, or "all pending" from a health check). The runner restarts each plugin
  // entry via the loader and reports per-item progress. Shares the single-mutation mutex.
  function startActivate({ names = [] } = {}) {
    if (running) throw new Error('Another apply is already running')
    if (typeof runActivate !== 'function') throw new Error('Activate is not available')
    const targets = [...new Set((Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && n.length > 0))]
    if (targets.length === 0) throw new Error('No plugins to activate')
    const total = targets.length
    const items = {}
    for (const name of targets) items[name] = { name, action: 'activate', state: 'pending', phase: null }
    const job = {
      id: randomUUID(), kind: 'activate', status: 'running', phase: 'activating', percent: 0,
      createdAt: Date.now(), items, total, completed: 0,
    }
    remember(job)
    running = { jobId: job.id, requestId: null }
    let completed = 0
    const onProgress = (ev) => {
      const it = items[ev.name] || (items[ev.name] = { name: ev.name, action: 'activate', state: 'pending' })
      it.state = ev.state
      it.phase = ev.phase ?? null
      if (ev.error) it.error = ev.error
      if (ev.application) it.application = ev.application
      if (ev.state === 'done' || ev.state === 'failed') {
        completed += 1
        job.completed = completed
        job.percent = Math.min(99, Math.round((completed / total) * 100))
      }
    }
    ;(async () => {
      try {
        const results = await runActivate(targets, { onProgress, jobId: job.id })
        job.results = results
        const ok = results.every((r) => r.ok)
        job.ok = ok
        job.status = ok ? 'done' : 'failed'
        job.phase = ok ? 'done' : 'error'
        job.percent = 100
        job.restartRequired = results.some((r) => r.restartRequired === true || r.application === 'restart-required')
        settleItems(job, job.ok)
        job.finishedAt = Date.now()
      } catch (error) {
        job.ok = false
        job.status = 'failed'
        job.phase = 'error'
        job.error = String(error?.message || error)
        job.percent = 100
        settleItems(job, job.ok)
        job.finishedAt = Date.now()
      } finally {
        running = null
      }
    })()
    return publicJob(job)
  }

  return { startScan, startApply, startEnable, startActivate, startRepair, startSelfUpdate, cancel, get, list, isRunning: () => Boolean(running) }
}