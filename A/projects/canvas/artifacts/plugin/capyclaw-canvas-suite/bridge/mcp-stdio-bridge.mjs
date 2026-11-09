/**
 * stdio ↔ 本机 HTTP MCP 代理（自带冷启动 + 自愈监督）。
 *
 * 为什么需要它：
 *   路由到固定端口的 `streamable-http` 配置有两个死结——
 *   1) 端口被别的软件占用时，套件直接起不来；
 *   2) 服务重启换端口后，客户端还指着旧端口。
 *   stdio 传输没有端口可占：DSH 拉起本代理，代理自己去注册表里找"当前真实端口"，
 *   端口变了就重新解析，因此端口可以动态分配。
 *
 * 为什么还要冷启动：
 *   历史故障——broker 拉起 workbench 后进程被外部杀掉，注册表里那行仍写着
 *   state:"running" + 旧端口。代理只读注册表就会对着死端口握手，客户端拿到 0 个
 *   工具，而插件 manager 里那条 mcp 行仍显示 active。**只要插件启用了，就必须
 *   能用**：代理是 DSH 一定会拉起的那个进程，所以由它保证服务在跑，而不是指望
 *   broker / 开机清单 / 用户手动启动。
 *
 * 契约：
 *   node -e <本文件源码> <serviceId>
 *   注册表路径：DSH_DISCOVERY_FILE 或 $DSH_HOME/services.json 或 ~/.dsh/services.json
 *
 * 行为：
 *   1) 解析服务实例：先看注册表，再看作坊目录里的 bridge.json / discovery.json；
 *      任何候选都必须通过 /healthz 自报身份（service|name|bridge === serviceId）才认。
 *   2) 没有健康实例 → 冷启动：在已安装清单里找该服务的 spec（cmd/ports/env/url），
 *      展开 ${PACKAGE_DIR}/${PORT} 后 detached 拉起，等 /healthz，再把注册表写对。
 *   3) stdin 每行一个 JSON-RPC → POST <url>/mcp；上游报错就先 ensure（必要时重启
 *      一次）再重试；仍然失败则回 JSON-RPC error，不静默挂死。
 *   4) 后台每 5s 心跳一次，服务死掉自动重启（会话期间始终可用）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import net from 'node:net'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

/* `node -e <源码> <id>` 时 process.argv 里没有脚本路径（argv[1] 就是 id）；
 * `node bridge.mjs <id>` 时 argv[1] 是脚本路径。两种形态都支持。 */
const serviceId = process.argv
  .slice(1)
  .find((arg) => arg && !arg.startsWith('-') && !arg.endsWith('.mjs'))
if (!serviceId) {
  process.stderr.write('mcp-stdio-bridge: 缺少 serviceId\n')
  process.exit(2)
}

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const discoveryFile = process.env.DSH_DISCOVERY_FILE || path.join(DSH_HOME, 'services.json')
const logDir = path.join(DSH_HOME, 'logs')
const logFile = path.join(logDir, `mcp-bridge-${serviceId}.log`)
const BRIDGE_OWNER = 'bridge'
const HEALTH_TIMEOUT_MS = 1500
/* 冷启动等待上限：默认 30s，测试可用 env 调小。 */
const START_TIMEOUT_MS = Number(process.env.DSH_MCP_BRIDGE_START_TIMEOUT_MS) || 30000
const HEARTBEAT_MS = Number(process.env.DSH_MCP_BRIDGE_HEARTBEAT_MS) || 5000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* stdout 是 MCP 通道，诊断只写 stderr / 日志文件。 */
function note(message) {
  try {
    fs.mkdirSync(logDir, { recursive: true })
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`)
  } catch { /* 日志失败不影响主流程 */ }
  try { process.stderr.write(`[mcp-stdio-bridge] ${message}\n`) } catch { /* 忽略 */ }
}

/* ---------------------------------------------------------------- 注册表 ---- */

function readRegistry() {
  try {
    return JSON.parse(fs.readFileSync(discoveryFile, 'utf8'))
  } catch {
    return null
  }
}

function readEntry() {
  const data = readRegistry()
  const row = data?.services?.[serviceId]
  if (!row?.url || row.state !== 'running') return null
  return row
}

/** 原子写注册表（只补/改本服务这一行，别动别人的）。 */
function writeRegistryRow(patch) {
  const data = readRegistry() || { version: 1, services: {} }
  data.version = data.version || 1
  data.services = data.services || {}
  data.services[serviceId] = {
    id: serviceId,
    healthPath: '/healthz',
    keepAlive: true,
    ...(data.services[serviceId] || {}),
    ...patch,
  }
  data.updatedAt = new Date().toISOString()
  const tmp = `${discoveryFile}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    fs.mkdirSync(path.dirname(discoveryFile), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
    fs.renameSync(tmp, discoveryFile)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch { /* 忽略 */ }
    note(`注册表写入失败: ${error.message}`)
  }
}

/* ------------------------------------------------------------ 健康探测 ---- */

async function probeHealth(url) {
  if (!url) return null
  try {
    const base = String(url).replace(/\/$/, '')
    const res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })
    if (!res.ok) return null
    const body = await res.json()
    if (body?.ok === false) return null
    const owner = body?.service || body?.name || body?.bridge
    if (owner && owner !== serviceId) return null
    return { url: base, body }
  } catch {
    return null
  }
}

/* -------------------------------------------------------- 清单里找 spec ---- */

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

/** 清单里挑出本服务；套件产物（数组）与 broker 注册表（映射）两种形状都认。 */
function pickService(manifest) {
  const list = Array.isArray(manifest?.services)
    ? manifest.services
    : Object.values(manifest?.services || {})
  const spec = list.find((item) => item && item.id === serviceId)
  return spec?.cmd?.length ? spec : null
}

/** 扫描已安装的套件，找声明了本服务的 services.json。 */
function findServiceSpec() {
  /* 引导片段已经把套件目录找到了（见 A/build/mcp-stdio-stub.mjs），不必再扫一遍。 */
  const override = process.env.DSH_SUITE_DIR
  if (override) {
    const manifestFile = path.join(override, 'services.json')
    const spec = pickService(readJson(manifestFile))
    if (spec) return { spec, baseDir: override, manifestFile }
  }

  const candidates = []
  const profilesRoot = path.join(DSH_HOME, 'profiles')
  let profiles = []
  try { profiles = fs.readdirSync(profilesRoot, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { /* 无 profiles */ }
  for (const profile of profiles) {
    const modules = path.join(profilesRoot, profile.name, 'node_modules')
    let scopes = []
    try { scopes = fs.readdirSync(modules, { withFileTypes: true }).filter((d) => d.isDirectory() || d.isSymbolicLink()) } catch { continue }
    for (const scope of scopes) {
      const scopeDir = path.join(modules, scope.name)
      if (!scope.name.startsWith('@')) {
        candidates.push(scopeDir)
        continue
      }
      let pkgs = []
      try { pkgs = fs.readdirSync(scopeDir, { withFileTypes: true }) } catch { continue }
      for (const pkg of pkgs) candidates.push(path.join(scopeDir, pkg.name))
    }
  }

  for (const dir of candidates) {
    const manifestFile = path.join(dir, 'services.json')
    if (!fs.existsSync(manifestFile)) continue
    const spec = pickService(readJson(manifestFile))
    if (!spec) continue
    return { spec, baseDir: dir, manifestFile }
  }
  return null
}

function expand(value, ctx) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z0-9_]+)\}/g, (m, name) => (name in ctx ? String(ctx[name]) : ''))
  }
  if (Array.isArray(value)) return value.map((v) => expand(v, ctx))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = expand(v, ctx)
    return out
  }
  return value
}

/** 作坊目录里的 url 线索（relay 自己写的 bridge.json / discovery.json）。 */
function dirUrls(hostDir) {
  if (!hostDir) return []
  const urls = []
  for (const name of ['bridge.json', 'discovery.json']) {
    const info = readJson(path.join(hostDir, name))
    if (info?.url) urls.push({ url: String(info.url).replace(/\/$/, ''), pid: info.pid, port: info.port, source: name })
  }
  return urls
}

/* --------------------------------------------------------------- 冷启动 ---- */

let ensureChain = Promise.resolve()
let lastStartAt = 0

async function resolveHealthy() {
  const row = readEntry()
  const candidates = []
  if (row) candidates.push({ url: row.url, pid: row.pid, source: 'registry' })

  const found = findServiceSpec()
  const hostDir = found ? hostDirFromSpec(found) : ''
  for (const item of dirUrls(hostDir)) if (!candidates.some((c) => c.url === item.url)) candidates.push(item)

  for (const candidate of candidates) {
    const health = await probeHealth(candidate.url)
    if (health) {
      if (!row || String(row.url).replace(/\/$/, '') !== health.url) {
        writeRegistryRow({ state: 'running', url: health.url, pid: candidate.pid || row?.pid || 0, ports: { main: Number(String(health.url).split(':').pop()) || 0 } })
      }
      return { url: health.url, health, found }
    }
  }
  return { url: '', found }
}

function hostDirFromSpec(found) {
  if (!found) return ''
  const cmd = found.spec.cmd || []
  const i = cmd.findIndex((arg) => arg === '--dir')
  if (i >= 0 && cmd[i + 1]) return expand(cmd[i + 1], { PACKAGE_DIR: found.baseDir })
  return ''
}

/** 让操作系统给一个空闲端口（服务器绑 0 再关），避免和别的软件抢固定端口。 */
function pickFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

/* 窗口/端口都由基建托管（@capyclaw/portal）。桥这里**不弹窗**：
 * 每次工具调用只往「端口活动台账」记一笔（count +1），DSH 界面右下角的浮动图标
 * （@capyclaw/portal-hud）读这份台账，用户点端口才真的开窗。 */
let portalModule = null
async function loadPortal(baseDir) {
  if (portalModule) return portalModule
  const file = path.join(baseDir, 'node_modules', '@capyclaw', 'portal', 'lib', 'index.mjs')
  portalModule = await import(pathToFileURL(file).href)
  return portalModule
}

/** 记一次端口活动：每次工具调用都会走；失败只打一行日志，绝不影响调用。 */
function markActivity(found, url) {
  const spec = found && found.spec
  if (!spec) return
  const key = spec.id || serviceId
  Promise.resolve()
    .then(async () => {
      const portal = await loadPortal(found.baseDir)
      if (typeof portal.recordActivity !== 'function') return
      portal.recordActivity({
        id: key,
        url: String(url || '').replace(/\/(healthz|health)\/?$/, ''),
        title: spec.window?.title || spec.title || key,
        window: spec.window || null,
        kind: 'tool',
      })
    })
    .catch((error) => {
      note(`${serviceId} 记账失败（不影响调用）：${error && error.message ? error.message : error}`)
    })
}

async function coldStart(found) {
  if (!found) throw new Error(`找不到 ${serviceId} 的安装清单（services.json）`)
  const { spec, baseDir } = found
  /* 清单里写死端口（如 dsh-skills:39321）就沿用；"auto" 自己挑一个空闲端口。
   * 注意 relay 把 `--port 0` 当"没传"，会退回默认 39311，所以这里必须先定号。 */
  const declared = Number(spec.ports?.main)
  const port = declared > 0 ? declared : await pickFreePort()
  const ctx = { PACKAGE_DIR: baseDir, PORT: port, ...(spec.env || {}) }
  const cmd = expand(spec.cmd, ctx)
  const args = expand(spec.args || cmd.slice(1), ctx)
  const cwd = spec.cwd ? expand(spec.cwd, ctx) : baseDir

  note(`冷启动 ${serviceId}: ${cmd[0]} ${args.join(' ')}（port ${port || 'auto'}）`)
  fs.mkdirSync(logDir, { recursive: true })
  const fd = fs.openSync(logFile, 'a')
  fs.writeSync(fd, `\n===== ${new Date().toISOString()} bridge spawn: ${cmd[0]} ${args.join(' ')} =====\n`)

  const child = spawn(cmd[0] === 'node' ? process.execPath : cmd[0], args, {
    cwd,
    env: { ...process.env, ...(spec.env || {}) },
    detached: true,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  })
  fs.closeSync(fd)
  child.unref()
  lastStartAt = Date.now()

  const hostDir = hostDirFromSpec(found)
  const deadline = Date.now() + START_TIMEOUT_MS
  let exited = null
  child.once('exit', (code, signal) => { exited = { code, signal } })

  /* 就绪判定不只看服务自己写的 bridge.json / discovery.json（有些服务不会写），
   * 也直接探我们挑定的端口——这样任何"健康端点 + 固定端口"的服务都能被拉起来。 */
  const readiness = () => {
    const list = dirUrls(hostDir).slice()
    if (port > 0) list.push({ url: `http://127.0.0.1:${port}`, source: 'port' })
    return list
  }

  while (Date.now() < deadline) {
    for (const item of readiness()) {
      const health = await probeHealth(item.url)
      if (health) {
        const pid = health.body?.pid || item.pid || child.pid
        writeRegistryRow({
          state: 'running',
          url: health.url,
          pid,
          ports: { main: Number(item.port) || Number(String(health.url).split(':').pop()) || port || 0 },
          ownership: BRIDGE_OWNER,
          startedAt: new Date().toISOString(),
        })
        note(`${serviceId} 已就绪 ${health.url}（pid ${pid}）`)
        /* 只记账，不开窗：窗口由用户在浮动图标里点出来。 */
        markActivity(found, health.url)
        return { url: health.url, health, found }
      }
    }
    if (exited) throw new Error(`冷启动失败：进程已退出（code ${exited.code}，日志 ${logFile}）`)
    await sleep(250)
  }
  throw new Error(`冷启动超时（${START_TIMEOUT_MS}ms，日志 ${logFile}）`)
}

/** 确保有健康实例；并发调用合并成一次。 */
function ensureService() {
  const attempt = async () => {
    const resolved = await resolveHealthy()
    if (resolved.url) return resolved
    if (!resolved.found) throw new Error(`service ${serviceId} 未就绪，且找不到安装清单（${discoveryFile}）`)
    /* DSH_MCP_BRIDGE_NO_SPAWN=1：只等外部把服务拉起来（测试/托管场景）。
     * 否则由桥自己冷启动——插件启用了就必须能用，不能指望别的进程。 */
    if (process.env.DSH_MCP_BRIDGE_NO_SPAWN === '1') {
      const deadline = Date.now() + START_TIMEOUT_MS
      while (Date.now() < deadline) {
        const again = await resolveHealthy()
        if (again.url) return again
        await sleep(250)
      }
      throw new Error(`service ${serviceId} 在 ${START_TIMEOUT_MS}ms 内未就绪（已禁用自动启动）`)
    }
    try {
      return await coldStart(resolved.found)
    } catch (error) {
      /* 冷启动期间可能有别的桥/ broker 抢先把服务拉起来了：再确认一次。 */
      const again = await resolveHealthy()
      if (again.url) return again
      throw error
    }
  }
  ensureChain = ensureChain.then(attempt, attempt)
  return ensureChain
}

/* --------------------------------------------------------------- 转发 ---- */

let sessionId = ''
let cachedUrl = ''

async function post(message) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const res = await fetch(cachedUrl + '/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(120000),
  })
  const sid = res.headers.get('mcp-session-id')
  if (sid) sessionId = sid
  if (res.status === 202 || res.status === 204) return []
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const text = await res.text()
  const out = []
  for (const line of text.split(/\r?\n/)) {
    const payload = line.startsWith('data:') ? line.slice(5).trim() : line.trim()
    if (!payload.startsWith('{')) continue
    try { out.push(JSON.parse(payload)) } catch { /* 非 JSON 行忽略 */ }
  }
  return out
}

/** 发一个 JSON-RPC 消息，返回解析后的消息数组（SSE 可能有多条）。 */
async function forward(message) {
  const first = await ensureService()
  cachedUrl = first.url
  /* 每次工具调用（读或写）都给这个端口记一笔：浮动图标上的数字 +1。
   * 不弹窗 —— 用户点图标里的端口才开窗。fire-and-forget，绝不拖慢调用。 */
  markActivity(first.found, first.url)
  try {
    return await post(message)
  } catch (firstError) {
    /* 上游可能刚被外部杀掉：重新 ensure（必要时重启），再试一次。 */
    note(`转发失败，尝试自愈：${firstError.message}`)
    sessionId = ''
    await sleep(300)
    const again = await ensureService()
    cachedUrl = again.url
    try {
      return await post(message)
    } catch (secondError) {
      throw new Error(`${firstError.message} → 自愈后仍失败: ${secondError.message}`)
    }
  }
}

/* ------------------------------------------------------------ 心跳守护 ---- */

function startHeartbeat() {
  const timer = setInterval(() => {
    /* 只在确认不健康时才动作，避免和业务请求抢时序。 */
    resolveHealthy().then((resolved) => {
      if (resolved.url) return
      ensureService().catch((error) => note(`心跳自愈失败：${error.message}`))
    }).catch(() => {})
  }, HEARTBEAT_MS)
  timer.unref?.()
}

/* --------------------------------------------------------------- 主循环 ---- */

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let chain = Promise.resolve()

rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return
  chain = chain.then(async () => {
    let message
    try { message = JSON.parse(text) } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`)
      return
    }
    try {
      const replies = await forward(message)
      for (const reply of replies) process.stdout.write(`${JSON.stringify(reply)}\n`)
    } catch (error) {
      if (message.id !== undefined) {
        process.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32603, message: `mcp-stdio-bridge(${serviceId}): ${error.message}` },
        })}\n`)
      }
    }
  })
})

rl.on('close', () => { chain.finally(() => process.exit(0)) })

/* 启动即预热：会话刚开会时把服务拉起来（失败只记日志，等首个请求重试）。 */
note(`启动 pid ${process.pid}，服务 ${serviceId}，注册表 ${discoveryFile}`)
ensureService()
  .then((ready) => { if (ready?.url) markActivity(ready.found, ready.url) })
  .catch((error) => note(`预热失败：${error.message}`))
startHeartbeat()
