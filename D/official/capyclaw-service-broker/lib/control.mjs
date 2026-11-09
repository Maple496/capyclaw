/**
 * dsh-service-broker 控制端点：外部投递结构化命令的入口。
 *
 * 端点（只绑 127.0.0.1）：
 *   GET  /healthz            中间件自身健康（唯一免鉴权端点）
 *   GET  /control/list       服务全量列表
 *   POST /control/apply      结构化命令批投递 { commands: [...], waitMs? }
 *   POST /control/start      { id? | service? }（id = 重放上次规格；service = 新规格）
 *   POST /control/stop       { id }
 *   GET  /control/doctor?id=
 *
 * 鉴权（**始终开启**，没有“默认放行”这一档）：
 *   - 来源必须是 loopback（防空闲网卡/远端误绑）；
 *   - 除 /healthz 外都要带 `x-broker-token`；
 *   - token 取 `DSH_BROKER_TOKEN`，没设就从 `<DSH_HOME>/broker-token` 读（不存在则以 0600 生成）；
 *   - 比较用定长时间比较；
 *   - 不返回任何 CORS 头：控制面是给本机进程/CLI 用的，不该被浏览器页面打到。
 */
import http from 'node:http'
import path from 'node:path'
import os from 'node:os'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'

const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/

function brokerHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/** token 文件的默认位置（`DSH_BROKER_TOKEN_FILE` 可覆盖）。 */
export function brokerTokenPath() {
  return process.env.DSH_BROKER_TOKEN_FILE || path.join(brokerHome(), 'broker-token')
}

/**
 * 解析控制面 token：显式参数 → 环境变量 → token 文件（缺则生成）。
 * 文件不可写时退回进程内随机 token（仍然强制鉴权，只是本机其它进程读不到）。
 */
export function resolveBrokerToken(explicit) {
  const given = explicit || process.env.DSH_BROKER_TOKEN
  if (given) return String(given)
  const file = brokerTokenPath()
  try {
    if (existsSync(file)) {
      const saved = readFileSync(file, 'utf8').trim()
      if (saved) return saved
    }
    mkdirSync(path.dirname(file), { recursive: true })
    const generated = randomBytes(24).toString('hex')
    writeFileSync(file, `${generated}\n`, { mode: 0o600 })
    return generated
  } catch {
    return randomBytes(24).toString('hex')
  }
}

function tokenMatches(expected, actual) {
  if (!expected) return false
  const a = Buffer.from(String(actual ?? ''), 'utf8')
  const b = Buffer.from(String(expected), 'utf8')
  if (a.length !== b.length) return false
  try { return timingSafeEqual(a, b) } catch { return false }
}

function isLoopback(address) {
  if (!address) return false
  return LOOPBACK.test(address)
}

function jsonBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { reject(new Error('bad json')) }
    })
    req.on('error', reject)
  })
}

function send(res, code, value) {
  const text = JSON.stringify(value)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(text)
}

const UNSAFE = /[&|<>^`\n\r]/

/**
 * @param {import('./engine.mjs').ServiceEngine} engine
 * @param {{ token?: string, manifestPath?: string }} options
 */
export function createControlServer(engine, options = {}) {
  const manifestPath = options.manifestPath
  const token = resolveBrokerToken(options.token)
  const tokenFile = (process.env.DSH_BROKER_TOKEN || options.token) ? '' : brokerTokenPath()

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = `${req.method} ${url.pathname}`
    try {
      if (!isLoopback(req.socket.remoteAddress)) {
        return send(res, 403, { ok: false, error: '只接受本机（loopback）请求' })
      }

      if (route !== 'GET /healthz') {
        if (!tokenMatches(token, req.headers['x-broker-token'])) {
          return send(res, 401, { ok: false, error: '需要 x-broker-token' })
        }
      }

      if (route === 'GET /healthz') {
        return send(res, 200, {
          ok: true,
          service: 'dsh-service-broker',
          role: 'middleware',
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          auth: 'token',
          ...(tokenFile ? { tokenFile } : {}),
        })
      }

      if (route === 'GET /control/list') {
        return send(res, 200, { ok: true, services: await engine.list() })
      }

      if (route === 'POST /control/apply') {
        const body = await jsonBody(req)
        const result = await engine.apply(body.commands || [], { waitMs: body.waitMs })
        return send(res, result.ok ? 200 : 207, result)
      }

      if (route === 'POST /control/start') {
        const body = await jsonBody(req)
        let spec = body.service
        if (!spec && body.id && manifestPath && existsSync(manifestPath)) {
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
          const services = Array.isArray(manifest) ? manifest : manifest.services
          spec = (services || []).find((s) => s.id === body.id)
          if (spec) spec = { ...spec, id: body.id }
        }
        if (!spec && body.id) {
          const row = (await engine.list()).find((s) => s.id === body.id)
          if (row?.url) return send(res, 200, { ok: true, services: [row] })
        }
        if (!spec) return send(res, 400, { ok: false, error: '缺 service 规格或可重放的 id' })
        // 内联规格是"让 broker 执行一条命令"的权力，禁止 shell 元字符，避免被拼进 shell。
        if (typeof spec.cmd === 'string' && UNSAFE.test(spec.cmd)) {
          return send(res, 400, { ok: false, error: 'service.cmd 含不安全的 shell 元字符' })
        }
        const result = await engine.apply([{ op: 'up', service: spec }], { waitMs: body.waitMs })
        return send(res, result.ok ? 200 : 207, result)
      }

      if (route === 'POST /control/stop') {
        const body = await jsonBody(req)
        if (!body.id) return send(res, 400, { ok: false, error: '缺 id' })
        return send(res, 200, await engine.stop(body.id))
      }

      if (route === 'GET /control/doctor') {
        const id = url.searchParams.get('id')
        if (!id) return send(res, 400, { ok: false, error: '缺 id' })
        return send(res, 200, await engine.doctor(id))
      }

      send(res, 404, { ok: false, error: `未知端点 ${route}` })
    } catch (err) {
      send(res, 400, { ok: false, error: err.message })
    }
  })
  // 供宿主打日志用：只暴露位置，不暴露 token 本身。
  server.brokerToken = token
  server.brokerTokenFile = tokenFile
  return server
}
