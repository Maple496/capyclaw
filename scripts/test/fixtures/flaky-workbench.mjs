/**
 * 稳定性测试夹具：一个可注入故障的最小 workbench 服务。
 *
 * 用途是给 service-broker 的引擎喂真实子进程，覆盖这些生产故障形态：
 *   - 慢启动（启动后 N ms 才开始监听）
 *   - 启动即崩（stderr 有原因，进程退出码非 0）
 *   - 监听成功但立刻退出（"进程在健康检查通过前退出"的最小复现）
 *   - 版本不符（端口上已有旧版本实例，验证拒绝/接管策略）
 *   - 日志噪音（验证 stdout/stderr 是否真的落盘）
 *
 * 只依赖 node 内置模块，任何机器上都能跑。
 */
import http from 'node:http'
import fs from 'node:fs'

/* 把自己的 pid 登记给父进程的兜底收割器：用例失败/超时也不会漏进程。 */
if (process.env.DSH_TEST_PIDFILE) {
  try { fs.appendFileSync(process.env.DSH_TEST_PIDFILE, `${process.pid}\n`) } catch { /* 尽力而为 */ }
}

const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}

const port = Number(arg('port', '0'))
const mode = arg('mode', 'ok')
const delayMs = Number(arg('delay', '0'))
const version = arg('version', '1.0.0')
const serviceId = arg('id', 'test-workbench')
const bridge = argv.includes('--bridge')

const log = (stream, line) => {
  const target = stream === 'err' ? process.stderr : process.stdout
  target.write(`[${serviceId}] ${line}\n`)
}

log('out', `boot mode=${mode} delay=${delayMs} version=${version} pid=${process.pid}`)

if (mode === 'crash') {
  log('err', 'fatal: simulated crash before listen')
  process.exit(3)
}

if (mode === 'hang') {
  /* 永远不监听：用于验证"有限等待"不会被一个病态服务拖死。 */
  log('out', 'hanging without listening')
  process.on('SIGTERM', () => process.exit(0))
  process.on('SIGINT', () => process.exit(0))
  /* 必须用一个真实定时器撑住事件循环：只靠未决的顶层 await，Node 在事件循环
   * 清空时会以 code 13 退出（Detected unsettled top-level await），"永远不就绪"
   * 的病态服务就变成了"启动即崩"，测不到有限等待本身。 */
  setInterval(() => {}, 60_000)
  await new Promise(() => {})
}

/* degrade：先健康，N ms 后健康端点开始返回 500（进程仍在）——模拟 relay 卡死。 */
const degradeAfterMs = Number(arg('degrade-after', '0'))
let degraded = false
if (degradeAfterMs > 0) setTimeout(() => { degraded = true; log('err', 'simulated degradation: healthz now 500') }, degradeAfterMs)

/* no-tools：健康端点正常，但 tools/list 返回空 —— 模拟"服务起来了但工具没注册"。 */

/* exit-after：先健康，N ms 后进程退出（默认 1500ms）——模拟「跑一会儿就死」的
 * 崩溃循环，给守护的重启退避/error 恢复回归用。比 listen-then-exit（50ms）长，
 * 确保 up 的健康轮询（300ms 间隔）能先看到健康。 */
const exitAfterMs = Number(arg('exit-after', '0'))

if (mode === 'listen-then-exit') {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, service: serviceId, pid: process.pid, version }))
  })
  server.listen(port, '127.0.0.1', () => {
    log('out', `listening on ${server.address().port} then exiting`)
    setTimeout(() => process.exit(0), 50)
  })
} else {
  const start = Date.now()
  const boot = () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        if (degraded) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, service: serviceId, pid: process.pid, version, error: 'degraded' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          service: serviceId,
          ...(bridge ? { bridge: serviceId, bridgeInfo: { id: serviceId, protocol: '1.0.0' } } : {}),
          pid: process.pid,
          version,
          uptimeSec: Math.round((Date.now() - start) / 1000),
        }))
        return
      }
      if (bridge && req.url === '/mcp' && req.method === 'POST') {
        let body = ''
        req.on('data', (chunk) => { body += chunk })
        req.on('end', () => {
          let id = 1
          let method = ''
          try { const parsed = JSON.parse(body); id = parsed.id ?? 1; method = parsed.method || '' } catch { /* 忽略坏包 */ }
          const result = method === 'tools/list'
            ? { tools: mode === 'no-tools' ? [] : [{ name: 'fake_one' }, { name: 'fake_two' }] }
            : { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: serviceId, version } }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
        })
        return
      }
      res.writeHead(404).end()
    })
    server.listen(port, '127.0.0.1', () => {
      log('out', `ready on ${server.address().port} after ${Date.now() - start}ms`)
      if (exitAfterMs > 0) setTimeout(() => { log('err', `simulated crash: exiting after ${exitAfterMs}ms`); process.exit(3) }, exitAfterMs)
    })
    const shutdown = () => server.close(() => process.exit(0))
    process.on('SIGTERM', shutdown)
    process.on('SIGINT', shutdown)
  }
  if (delayMs > 0) {
    log('out', `sleeping ${delayMs}ms before listen`)
    setTimeout(boot, delayMs)
  } else {
    boot()
  }
}
