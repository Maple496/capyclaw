/**
 * Host half of the "drop to install" bundle.
 *
 * A browser cannot hand a dropped File to the Host, so this half exposes two loopback routes
 * on the Web carrier:
 *
 *   GET  /dsh-plugin-drop/health   -> availability probe for the page
 *   POST /dsh-plugin-drop/prepare  -> unpack an uploaded .zip/.tgz/.tar.gz into a persistent
 *                                     local folder and answer the absolute directory the
 *                                     Plugin Manager installer accepts as a spec
 *
 * Installing stays with the shipped Plugins page: the browser half hands the returned
 * directory to that page's own `install({ spec })`, so the confirm step, progress,
 * cancellation and pnpm diagnostics remain the shipped UI's.
 */
import { inspectArchive, materialize, unpack } from './archive.js'

const ROUTE_PREFIX = '/dsh-plugin-drop'
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
const MAX_ENTRIES = 4096

export const name = 'plugin-drop'

export const inject = ['webServer']

export function apply(ctx) {
  const webServer = ctx.webServer
  const route = (name, handler) =>
    ctx.effect(
      () => webServer.register({ kind: 'exact', path: `${ROUTE_PREFIX}/${name}`, handler, auth: 'anonymous' }),
      `plugin-drop: ${name} route`,
    )

  route('health', (req, res) => sendJson(res, 200, { ok: true }))
  route('prepare', (req, res) => prepare(webServer, req, res))
}

async function prepare(webServer, req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method-not-allowed', message: 'Use POST.' })
    return
  }
  if (!isLocalCaller(webServer, req)) {
    sendJson(res, 403, { ok: false, error: 'forbidden', message: 'Only a local page may install plugins.' })
    return
  }

  try {
    const body = await readBody(req, MAX_ARCHIVE_BYTES)
    if (body.length === 0) {
      sendJson(res, 200, { ok: false, error: 'empty', message: '上传的压缩包是空的。' })
      return
    }
    const entries = unpack(body, decodeFilename(req.headers['x-dsh-filename']))
    if (entries.length === 0) throw new Error('压缩包里没有任何文件。')
    if (entries.length > MAX_ENTRIES) {
      throw new Error(`压缩包里的文件太多（${entries.length} 个），超出 ${MAX_ENTRIES} 的上限。`)
    }

    const fact = inspectArchive(entries)
    const spec = await materialize(entries, fact.dir)

    sendJson(res, 200, {
      ok: true,
      spec,
      name: fact.name,
      version: fact.version,
      description: fact.description,
      files: entries.length,
    })
  } catch (error) {
    sendJson(res, 200, { ok: false, error: 'unpack-failed', message: messageOf(error) })
  }
}

/** Reject cross-site callers; tolerate both loopback spellings of the same page. */
function isLocalCaller(webServer, req) {
  const origin = req.headers.origin
  if (!origin) return true
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true
  try {
    return origin === webServer.getOrigin()
  } catch {
    return false
  }
}

function decodeFilename(header) {
  const raw = Array.isArray(header) ? header[0] : header
  if (!raw) return 'plugin.zip'
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

async function readBody(req, limit) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw new Error(`压缩包超过 ${Math.round(limit / 1024 / 1024)} MB 上限。`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  })
  res.end(body)
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
