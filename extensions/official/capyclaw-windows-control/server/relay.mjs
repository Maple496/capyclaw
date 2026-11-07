#!/usr/bin/env node
/**
 * windows-control relay：给 windows-mcp 补一层 DSH 需要的壳。
 *
 * 职责只有四件事：
 *   1. 拉起并守护 `uvx --from windows-mcp windows-mcp serve`（Python 3.14）；
 *   2. 对外暴露固定端口的 Streamable HTTP `/mcp`，原样代理 JSON-RPC；
 *   3. 补 `/healthz`（service-broker 的存活判据，带自报 pid）；
 *   4. 注入本地工具 `windows_capabilities`（suite 契约检查要 contractVersion）。
 *
 * 端口分工：对外端口由 foundation runtime-driver 固定（39660）；
 * 上游端口每次启动临时分配，避免与用户已有的 windows-mcp 实例抢端口。
 */
import http from 'node:http'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

import {
  buildUpstreamArgs,
  buildUpstreamEnv,
  readConfig,
} from '../lib/config.mjs'
import {
  augmentToolsList,
  capabilityResult,
  isCapabilityCall,
  parseSseOrJson,
  rpcError,
  toolNamesFrom,
} from '../lib/mcp-json.mjs'

const require = createRequire(import.meta.url)
const pkg = require('../package.json')

const PLUGIN_NAME = 'windows-control'
const CONTRACT_VERSION = '1.0.0'
const MAX_REQUEST_BYTES = 8 * 1024 * 1024
const LOG_ROTATE_BYTES = 2 * 1024 * 1024

const startedAt = Date.now()
const stats = { forwarded: 0, local: 0, errors: 0, restarts: 0 }

/* ------------------------------------------------------------------ *
 * 启动参数与配置
 * ------------------------------------------------------------------ */

function parseArgv(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') out.port = Number(argv[++i])
    else if (argv[i] === '--host') out.host = argv[++i]
  }
  return out
}

const cli = parseArgv(process.argv.slice(2))
const config = {
  ...readConfig(process.env),
  version: process.env.DSH_WINDOWS_MCP_VERSION || pkg.version || '0.0.0',
}
if (Number.isInteger(cli.port) && cli.port > 0) config.port = cli.port
if (cli.host) config.host = cli.host
if (!config.logDir) config.logDir = path.join(os.homedir(), '.dsh-windows-control')

/* ------------------------------------------------------------------ *
 * 日志：broker 用 stdio:'ignore' 拉起本进程，控制台输出会丢；落一份文件。
 * ------------------------------------------------------------------ */

let logBytes = 0

function writeLog(line) {
  process.stderr.write(line)
  try {
    fs.mkdirSync(config.logDir, { recursive: true })
    const file = path.join(config.logDir, 'relay.log')
    if (logBytes === 0) {
      try { logBytes = fs.statSync(file).size } catch { logBytes = 0 }
    }
    if (logBytes > LOG_ROTATE_BYTES) {
      try { fs.renameSync(file, `${file}.1`) } catch { /* 轮转失败不阻塞 */ }
      logBytes = 0
    }
    fs.appendFileSync(file, line)
    logBytes += Buffer.byteLength(line)
  } catch { /* 日志失败不影响主链路 */ }
}

function log(level, message) {
  writeLog(`${new Date().toISOString()} [${level}] ${message}\n`)
}

/* ------------------------------------------------------------------ *
 * 上游进程
 * ------------------------------------------------------------------ */

const upstream = {
  state: 'starting', // starting | ready | failed | stopped
  port: null,
  pid: null,
  child: null,
  restarts: 0,
  lastError: null,
  tools: [],
}

let shuttingDown = false
let pollTimer = null
let restartTimer = null
let readinessWaiters = []

function resolveReadinessWaiters(error) {
  const waiters = readinessWaiters
  readinessWaiters = []
  for (const waiter of waiters) {
    if (error) waiter.reject(error)
    else waiter.resolve()
  }
}

function setState(state) {
  upstream.state = state
  if (state === 'ready') resolveReadinessWaiters(null)
  if (state === 'failed' || state === 'stopped') {
    resolveReadinessWaiters(new Error(upstream.lastError || `windows-mcp ${state}`))
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.unref()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

async function probeUpstream() {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4000)
  try {
    const res = await fetch(`http://127.0.0.1:${upstream.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'ready-probe',
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'dsh-windows-control', version: config.version },
        },
      }),
      signal: controller.signal,
    })
    if (!res.ok) return false
    await res.arrayBuffer()
    return true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

function startReadinessLoop() {
  clearTimeout(pollTimer)
  const deadline = Date.now() + config.startupTimeoutMs
  let warned = false

  const tick = async () => {
    if (shuttingDown || !upstream.child) return
    if (upstream.state === 'ready' || upstream.state === 'failed') return
    if (await probeUpstream()) {
      setState('ready')
      log('info', `windows-mcp 就绪（pid ${upstream.pid}, 上游端口 ${upstream.port}）`)
      return
    }
    if (Date.now() > deadline && !warned) {
      warned = true
      upstream.lastError = `windows-mcp 在 ${config.startupTimeoutMs}ms 内未就绪`
      log('warn', upstream.lastError)
    }
    pollTimer = setTimeout(tick, warned ? 2000 : 400)
  }

  tick()
}

function scheduleRestart(reason) {
  if (shuttingDown) return
  if (upstream.restarts >= config.maxRestarts) {
    upstream.lastError = `${reason}；已达最大重启次数 ${config.maxRestarts}`
    setState('failed')
    log('error', upstream.lastError)
    return
  }
  upstream.restarts += 1
  stats.restarts += 1
  const delay = Math.min(1000 * 2 ** (upstream.restarts - 1), 8000)
  setState('starting')
  log('warn', `${reason}；${delay}ms 后第 ${upstream.restarts} 次重启`)
  restartTimer = setTimeout(() => {
    restartTimer = null
    startUpstream().catch((error) => {
      upstream.lastError = String(error?.message || error)
      scheduleRestart(`重启失败：${upstream.lastError}`)
    })
  }, delay)
}

async function startUpstream() {
  if (shuttingDown || upstream.child) return
  upstream.port = await freePort()
  upstream.lastError = null
  upstream.tools = []
  setState('starting')

  const args = buildUpstreamArgs(config, upstream.port)
  const env = buildUpstreamEnv(config)
  log('info', `拉起上游：${config.uvx} ${args.join(' ')}`)

  let child
  try {
    child = spawn(config.uvx, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    upstream.lastError = `spawn ${config.uvx} 失败：${error.message}`
    setState('failed')
    log('error', upstream.lastError)
    return
  }

  upstream.child = child
  upstream.pid = child.pid ?? null

  const forward = (stream, level) => {
    stream.setEncoding('utf8')
    let buffer = ''
    stream.on('data', (chunk) => {
      buffer += chunk
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) if (line.trim()) log(level, `[upstream] ${line}`)
    })
  }
  forward(child.stdout, 'info')
  forward(child.stderr, 'error')

  child.on('error', (error) => {
    upstream.lastError = `windows-mcp 进程错误：${error.message}`
    log('error', upstream.lastError)
    upstream.child = null
    upstream.pid = null
    if (error.code === 'ENOENT') setState('failed')
    else scheduleRestart(upstream.lastError)
  })

  child.on('exit', (code, signal) => {
    upstream.child = null
    upstream.pid = null
    clearTimeout(pollTimer)
    if (shuttingDown) {
      setState('stopped')
      return
    }
    const reason = `windows-mcp 退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`
    log('warn', reason)
    upstream.lastError = reason
    scheduleRestart(reason)
  })

  startReadinessLoop()
}

/** 等上游就绪；starting 会一直等，failed 立即失败。 */
function waitForReady(timeoutMs) {
  if (upstream.state === 'ready') return Promise.resolve()
  if (upstream.state === 'failed') {
    return Promise.reject(new Error(upstream.lastError || 'windows-mcp 启动失败'))
  }
  if (shuttingDown) return Promise.reject(new Error('relay 正在关闭'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      readinessWaiters = readinessWaiters.filter((waiter) => waiter !== entry)
      reject(new Error(`windows-mcp 在 ${timeoutMs}ms 内未就绪`))
    }, timeoutMs)
    const entry = {
      resolve: () => { clearTimeout(timer); resolve() },
      reject: (error) => { clearTimeout(timer); reject(error) },
    }
    readinessWaiters.push(entry)
  })
}

/* ------------------------------------------------------------------ *
 * HTTP 工具
 * ------------------------------------------------------------------ */

function sendJson(res, status, body, headers = {}) {
  if (res.destroyed) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    ...headers,
  })
  res.end(text)
}

function sendRaw(res, status, text, contentType = 'text/plain; charset=utf-8') {
  if (res.destroyed) return
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function sendRpcError(res, id, code, message) {
  return sendJson(res, 200, rpcError(id, code, message))
}

/** MCP 通知/仅通知批量：202 且无正文。 */
function sendAccepted(res) {
  if (res.destroyed) return
  res.writeHead(202, { 'content-length': 0 })
  res.end()
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_REQUEST_BYTES) {
        const error = new Error('请求体过大')
        error.code = 'BODY_TOO_LARGE'
        req.destroy()
        reject(error)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

const REQUEST_HEADER_BLOCKLIST = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'upgrade'])
const RESPONSE_HEADER_BLOCKLIST = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'content-length'])

function filteredHeaders(headers, blocklist) {
  const out = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || blocklist.has(key.toLowerCase())) continue
    out[key] = value
  }
  return out
}

function upstreamHeaders(req) {
  return filteredHeaders(req.headers, REQUEST_HEADER_BLOCKLIST)
}

/* ------------------------------------------------------------------ *
 * 上游请求
 * ------------------------------------------------------------------ */

function requestUpstream(payload, sessionId = '') {
  const body = Buffer.from(JSON.stringify(payload))
  const target = `http://127.0.0.1:${upstream.port}`
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'content-length': String(body.length),
  }
  // stateful 模式下 tools/list 必须带调用方的会话；stateless 下带了也无害。
  if (sessionId) headers['mcp-session-id'] = sessionId
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: upstream.port,
      path: '/mcp',
      method: 'POST',
      headers,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode || 502,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
        url: target,
      }))
      res.on('error', reject)
    })
    req.setTimeout(config.requestTimeoutMs, () => req.destroy(new Error(`上游 ${config.requestTimeoutMs}ms 未响应`)))
    req.on('error', reject)
    req.end(body)
  })
}

function streamProxy(req, res, body) {
  const target = `http://127.0.0.1:${upstream.port}`
  const headers = upstreamHeaders(req)
  if (body) headers['content-length'] = String(body.length)

  const upstreamReq = http.request({
    host: '127.0.0.1',
    port: upstream.port,
    path: '/mcp',
    method: req.method,
    headers,
  }, (upstreamRes) => {
    if (res.destroyed) { upstreamRes.destroy(); return }
    res.writeHead(upstreamRes.statusCode || 502, filteredHeaders(upstreamRes.headers, RESPONSE_HEADER_BLOCKLIST))
    upstreamRes.pipe(res)
    upstreamRes.on('error', () => res.destroy())
  })

  upstreamReq.setTimeout(config.requestTimeoutMs, () => upstreamReq.destroy(new Error(`上游 ${config.requestTimeoutMs}ms 未响应`)))
  upstreamReq.on('error', (error) => {
    stats.errors += 1
    log('error', `代理 ${req.method} /mcp 失败：${error.message}（${target}）`)
    if (!res.headersSent) sendRpcError(res, null, -32000, `windows-mcp 不可达：${error.message}`)
    else res.destroy()
  })
  upstreamReq.end(body ?? undefined)
}

/* ------------------------------------------------------------------ *
 * 契约工具
 * ------------------------------------------------------------------ */

let refreshPromise = null

async function refreshTools(sessionId = '') {
  if (upstream.state !== 'ready') return upstream.tools
  if (refreshPromise) return refreshPromise
  refreshPromise = (async () => {
    try {
      const result = await requestUpstream({ jsonrpc: '2.0', id: 'capabilities-refresh', method: 'tools/list' }, sessionId)
      if (result.status >= 400) return upstream.tools
      const parsed = parseSseOrJson(result.text)
      const list = Array.isArray(parsed) ? parsed : [parsed]
      for (const message of list) {
        const names = toolNamesFrom(message)
        if (names) upstream.tools = names
      }
    } catch (error) {
      log('warn', `刷新工具清单失败：${error.message}`)
    } finally {
      refreshPromise = null
    }
    return upstream.tools
  })()
  return refreshPromise
}

function capabilityPayload() {
  return {
    contractVersion: CONTRACT_VERSION,
    plugin: { name: PLUGIN_NAME, version: config.version },
    upstream: {
      state: upstream.state,
      package: config.packageSpec,
      python: config.python,
      port: upstream.port,
      pid: upstream.pid,
      restarts: upstream.restarts,
      lastError: upstream.lastError,
    },
    tools: upstream.tools,
    toolCount: upstream.tools.length,
    policy: {
      tools: config.tools,
      excludeTools: config.excludeTools,
      telemetry: config.telemetry,
      screenshotFlash: config.screenshotFlash,
      stateless: config.stateless,
    },
  }
}

async function localCapabilityResponse(message, sessionId = '') {
  if (message?.id === undefined || message?.id === null) return null
  try {
    await waitForReady(10000)
  } catch { /* 未就绪也返回契约，让调用方看到状态 */ }
  await refreshTools(sessionId)
  return capabilityResult(message, capabilityPayload())
}

/* ------------------------------------------------------------------ *
 * /mcp 代理
 * ------------------------------------------------------------------ */

async function handleMcp(req, res) {
  if (req.method !== 'POST') {
    // Streamable HTTP 的 GET（SSE 流）与 DELETE（结束会话）原样转发。
    try {
      await waitForReady(config.startupTimeoutMs)
    } catch (error) {
      return sendJson(res, 503, { error: String(error.message || error) })
    }
    return streamProxy(req, res, null)
  }

  let body
  try {
    body = await readBody(req)
  } catch (error) {
    return sendRpcError(res, null, -32600, error.code === 'BODY_TOO_LARGE' ? '请求体过大' : '读取请求失败')
  }

  let payload
  try {
    payload = JSON.parse(body.toString('utf8'))
  } catch {
    return sendRpcError(res, null, -32700, 'Parse error')
  }

  const batch = Array.isArray(payload)
  const messages = batch ? payload : [payload]
  if (batch && messages.length === 0) return sendRpcError(res, null, -32600, 'Invalid Request')

  const rawSession = req.headers['mcp-session-id']
  const sessionId = Array.isArray(rawSession) ? rawSession[0] : (rawSession || '')

  const local = new Set()
  let remoteCount = 0
  let needsBuffer = false
  for (const [index, message] of messages.entries()) {
    if (isCapabilityCall(message)) {
      local.add(index)
      continue
    }
    remoteCount += 1
    if (message?.method === 'tools/list') needsBuffer = true
  }

  if (remoteCount === 0) {
    stats.local += 1
    const responses = []
    for (const index of local) {
      const response = await localCapabilityResponse(messages[index], sessionId)
      if (response) responses.push(response)
    }
    if (!responses.length) return sendAccepted(res)
    return sendJson(res, 200, batch ? responses : responses[0])
  }

  try {
    await waitForReady(config.startupTimeoutMs)
  } catch (error) {
    stats.errors += 1
    return sendRpcError(res, null, -32000, String(error.message || error))
  }

  // 无本地调用、无需改写工具列表：直接流式转发，截图等大响应不落内存。
  if (!local.size && !needsBuffer) {
    stats.forwarded += 1
    return streamProxy(req, res, body)
  }

  const remoteMessages = messages.filter((_, index) => !local.has(index))
  const remotePayload = batch ? remoteMessages : remoteMessages[0]

  let result
  try {
    result = await requestUpstream(remotePayload, sessionId)
  } catch (error) {
    stats.errors += 1
    log('error', `上游请求失败：${error.message}`)
    return sendRpcError(res, null, -32000, `windows-mcp 不可达：${error.message}`)
  }
  stats.forwarded += 1

  if (result.status >= 400) {
    return sendRaw(res, result.status, result.text || `上游 HTTP ${result.status}`)
  }

  let parsed
  try {
    parsed = parseSseOrJson(result.text)
  } catch (error) {
    stats.errors += 1
    return sendRpcError(res, null, -32700, `上游响应无法解析：${error.message}`)
  }

  if (parsed === null || parsed === undefined) {
    if (!local.size) return sendJson(res, result.status, {})
    parsed = []
  }

  const remoteResponses = Array.isArray(parsed) ? parsed : [parsed]
  for (const message of remoteResponses) {
    augmentToolsList(message)
    const names = toolNamesFrom(message)
    if (names) upstream.tools = names
  }

  const forwardHeaders = result.headers['mcp-session-id']
    ? { 'mcp-session-id': result.headers['mcp-session-id'] }
    : {}

  if (!local.size) {
    return sendJson(res, result.status, parsed, forwardHeaders)
  }

  const byId = new Map()
  for (const message of remoteResponses) {
    if (message && message.id !== undefined && message.id !== null) byId.set(String(message.id), message)
  }

  const merged = []
  for (const [index, message] of messages.entries()) {
    if (local.has(index)) {
      stats.local += 1
      const response = await localCapabilityResponse(message, sessionId)
      if (response) merged.push(response)
      continue
    }
    if (message?.id === undefined || message?.id === null) continue
    const response = byId.get(String(message.id))
    if (response) merged.push(response)
  }

  if (!merged.length) return sendAccepted(res)
  return sendJson(res, 200, batch ? merged : merged[0], forwardHeaders)
}

/* ------------------------------------------------------------------ *
 * HTTP 服务
 * ------------------------------------------------------------------ */

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`)
  const pathname = url.pathname.replace(/\/{2,}/g, '/')

  if (pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
    const ok = upstream.state !== 'failed'
    return sendJson(res, ok ? 200 : 503, {
      ok,
      pid: process.pid,
      name: PLUGIN_NAME,
      version: config.version,
      contractVersion: CONTRACT_VERSION,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      upstream: {
        state: upstream.state,
        ready: upstream.state === 'ready',
        package: config.packageSpec,
        python: config.python,
        pid: upstream.pid,
        port: upstream.port,
        restarts: upstream.restarts,
        lastError: upstream.lastError,
      },
      tools: { count: upstream.tools.length },
    })
  }

  if (pathname === '/metrics' && req.method === 'GET') {
    return sendJson(res, 200, {
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      ...stats,
      upstream: {
        state: upstream.state,
        pid: upstream.pid,
        port: upstream.port,
        restarts: upstream.restarts,
        toolCount: upstream.tools.length,
      },
    })
  }

  if (pathname === '/mcp') {
    handleMcp(req, res).catch((error) => {
      stats.errors += 1
      log('error', `处理 /mcp 失败：${error.stack || error.message}`)
      if (!res.headersSent) sendJson(res, 500, rpcError(null, -32603, 'Internal error'))
      else res.destroy()
    })
    return
  }

  sendJson(res, 404, { error: `未知路径：${pathname}` })
})

// 这个端点等价于整机操作权，只允许回环绑定。
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])
if (!LOOPBACK_HOSTS.has(config.host)) {
  log('warn', `拒绝绑定非回环地址 ${config.host}，强制改为 127.0.0.1`)
  config.host = '127.0.0.1'
}

server.on('error', (error) => {
  log('error', `relay 监听 ${config.host}:${config.port} 失败：${error.message}`)
  process.exit(1)
})

server.listen(config.port, config.host, () => {
  log('info', `relay 已监听 http://${config.host}:${config.port}（contract v${CONTRACT_VERSION}）`)
  startUpstream().catch((error) => {
    upstream.lastError = String(error?.message || error)
    setState('failed')
    log('error', `启动上游失败：${upstream.lastError}`)
  })
})

/* ------------------------------------------------------------------ *
 * 退出
 * ------------------------------------------------------------------ */

function killUpstream() {
  const pid = upstream.child?.pid ?? upstream.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      try { process.kill(pid, 'SIGTERM') } catch { /* 已退出 */ }
    }
  } catch { /* 回收失败不阻塞退出 */ }
}

function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  log('info', `收到 ${signal}，正在关闭`)
  clearTimeout(pollTimer)
  clearTimeout(restartTimer)
  killUpstream()
  setState('stopped')
  server.close()
  setTimeout(() => process.exit(0), 600).unref()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('unhandledRejection', (error) => log('error', `未处理的 Promise 拒绝：${error?.stack || error}`))

export { server, config }
