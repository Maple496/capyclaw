/**
 * Generic wizard HTTP route factory. Parameterizes the business-specific bits of
 * Capyclaw's wizardHandler so any plugin can mount the same scan/consent/progress
 * contract under its own prefix.
 *
 *   createWizardRoutes({
 *     prefix,            // e.g. '/myplugin/setup/api/' (must end with '/')
 *     engine,            // createJobEngine(...)
 *     state,             // () => ({ platform, onboarded, ...extra })  — read-only snapshot
 *     onConsent,         // (body) => void  — called after a consent-bound apply starts (mark onboarded)
 *     onDismiss,         // () => void      — mark this profile handled without applying
 *   }) -> async (req, res) handler for webServer.register({kind:'prefix', path:prefix, handler})
 *
 * Routes: GET state | POST scan | GET jobs/<id> | POST apply | POST cancel | POST dismiss
 * Consent binding lives in the engine (apply requires a completed scanId); this layer
 * only transports. Errors surface as 400 {ok:false,error}; unknown routes 404.
 */
export function createWizardRoutes({ prefix, engine, state, onConsent = () => {}, onDismiss = () => {} }) {
  const send = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(obj))
  }
  const readBody = (req) => new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > 1e6) { reject(new Error('request body too large')); req.destroy() }
    })
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}) } catch (error) { reject(error) } })
    req.on('error', reject)
  })
  return async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname
      const route = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : ''
      if (route === 'state' && req.method === 'GET') {
        const snap = state() || {}
        return send(res, 200, {
          ok: true, ...snap,
          onboarded: Boolean(snap.onboarded), running: engine.isRunning(),
          jobs: engine.list().map((j) => ({ id: j.id, kind: j.kind, status: j.status, percent: j.percent })),
        })
      }
      if (route === 'scan' && req.method === 'POST') {
        const body = await readBody(req)
        return send(res, 200, { ok: true, job: engine.startScan(body) })
      }
      if (route.startsWith('jobs/') && req.method === 'GET') {
        const job = engine.get(route.slice('jobs/'.length))
        return job ? send(res, 200, { ok: true, job }) : send(res, 404, { ok: false, error: 'job not found' })
      }
      if (route === 'apply' && req.method === 'POST') {
        const body = await readBody(req)
        const job = engine.startApply({ scanId: body.scanId, allowVersionChange: body.allowVersionChange !== false, exclude: body.exclude })
        onConsent(body)
        return send(res, 200, { ok: true, job })
      }
      if (route === 'cancel' && req.method === 'POST') {
        const body = await readBody(req)
        return send(res, 200, { ok: true, result: await engine.cancel(body.jobId) })
      }
      if (route === 'dismiss' && req.method === 'POST') {
        onDismiss()
        return send(res, 200, { ok: true })
      }
      return send(res, 404, { ok: false, error: 'unknown route' })
    } catch (error) {
      return send(res, 400, { ok: false, error: String(error?.message || error) })
    }
  }
}
