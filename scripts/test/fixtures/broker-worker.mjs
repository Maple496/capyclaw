/**
 * 模拟"上一代 broker 进程"：拉起服务、写结果文件、然后退出。
 *
 * 用途：制造 `keepAlive 服务还活着 + broker 进程已死 + 收据还在` 这个生产形态，
 * 验证新 broker 能否接管，而不是被归属收据卡死。
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}

const enginePath = arg('engine')
const discoveryPath = arg('discovery')
const logDir = arg('logdir')
const resultFile = arg('result')
const port = Number(arg('port'))
const fixture = arg('fixture')

const { ServiceEngine } = await import(pathToFileURL(enginePath).href)

const engine = new ServiceEngine({
  discoveryPath,
  logDir,
  log: () => {},
  defaultWaitMs: 8000,
})

const row = await engine.up({
  id: 'test-workbench',
  cmd: [process.execPath, fixture, '--port', String(port), '--mode', 'ok'],
  ports: { main: port },
  url: 'http://127.0.0.1:${PORT}',
  healthPath: '/healthz',
  keepAlive: true,
})

fs.mkdirSync(path.dirname(resultFile), { recursive: true })
fs.writeFileSync(resultFile, JSON.stringify({ pid: row.pid, port }))

// broker 进程退出；服务是 detached + keepAlive，应当继续存活。
process.exit(0)
