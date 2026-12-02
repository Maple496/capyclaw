import { randomUUID } from 'node:crypto'

/**
 * In-memory job engine for a setup wizard. A scan produces a plan; an apply
 * consumes a completed scan (server-side consent binding) and reports per-item
 * progress. Jobs launch asynchronously and are polled by id; only one apply runs
 * at a time. Jobs are pruned to the last `maxJobs`.
 *
 * Reusable as-is: inject your business logic via the three callbacks.
 *   runScan(opts) -> plan {actions:[{name,action,...}], manifest:{bundles:[...]}}
 *   runApply(plan, {onProgress, requestId, allowVersionChange}) -> [{ok, application}]
 *     call onProgress({name, action, state:'running'|'done'|'failed', phase, application, error})
 *   cancelInstall(requestId) -> native pluginManager.cancelInstall(requestId)
 */
export function createJobEngine({ runScan, runApply, cancelInstall, maxJobs = 20 }) {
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
        job.finishedAt = Date.now()
      } catch (error) {
        job.status = 'failed'
        job.phase = 'error'
        job.error = String(error?.message || error)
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
    const filteredPlan = { ...plan, actions: plan.actions.filter((a) => a.action === 'keep' || !excluded.has(a.name)) }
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
        const results = await runApply(filteredPlan, { onProgress, requestId, allowVersionChange })
        job.results = results
        const ok = results.every((r) => r.ok)
        job.ok = ok
        job.status = ok ? 'done' : 'failed'
        job.phase = ok ? 'done' : 'error'
        job.percent = 100
        job.restartRequired = results.some((r) => r.application === 'restart-required')
        job.finishedAt = Date.now()
      } catch (error) {
        job.ok = false
        job.status = 'failed'
        job.phase = 'error'
        job.error = String(error?.message || error)
        job.percent = 100
        job.finishedAt = Date.now()
      } finally {
        running = null
      }
    })()
    return publicJob(job)
  }

  async function cancel(jobId) {
    const job = jobs.get(jobId)
    if (!job || job.kind !== 'apply' || job.status !== 'running' || !cancelInstall) return { status: 'not-running' }
    const result = await cancelInstall(job.requestId)
    return result || { status: 'not-running' }
  }

  return { startScan, startApply, cancel, get, list, isRunning: () => Boolean(running) }
}
