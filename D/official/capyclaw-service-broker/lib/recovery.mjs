// Durable spawn receipts are separate from discovery, which is only observational.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const POWERSHELL = process.env.DSH_POWERSHELL || 'powershell.exe'
const QUERY_TIMEOUT_MS = 5000

/**
 * 把子进程输出写到临时文件而不是管道。
 *
 * 动机：`spawn` 的管道 stdio 在受限环境下会被直接拒绝（EPERM），而身份查询失败
 * 会让 broker 拒绝启动**所有**服务——这是把"环境限制"放大成"整个中间件不可用"。
 * 文件重定向只依赖普通的文件写入权限，且在沙箱里同样可用。
 *
 * @template T
 * @param {(file: string, fd: number) => T} fn
 * @returns {T}
 */
function withTempFile(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ident-'))
  const file = path.join(dir, 'out.txt')
  fs.writeFileSync(file, '')
  const fd = fs.openSync(file, 'a')
  try {
    return fn(file, fd)
  } finally {
    try { fs.closeSync(fd) } catch { /* 已关闭 */ }
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 尽力清理 */ }
  }
}

/**
 * 同步跑一次 PowerShell 查询，返回 { status, stdout }，永不抛。
 * 走文件重定向：不占用管道，也不受管道被禁的环境影响。
 */
export function runPowerShellSync(script) {
  return withTempFile((file, fd) => {
    let r
    try {
      r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], {
        stdio: ['ignore', fd, fd],
        windowsHide: true,
        timeout: QUERY_TIMEOUT_MS,
      })
    } catch {
      return { status: -1, stdout: '' }
    }
    let out = ''
    try { out = fs.readFileSync(file, 'utf8') } catch { /* 读不到就当空 */ }
    return { status: r?.status ?? -1, stdout: out }
  })
}

/** 异步版：同样是文件重定向，避免管道与 stdout 缓冲问题。 */
export function runPowerShellAsync(script) {
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ident-'))
    const file = path.join(dir, 'out.txt')
    const cleanup = () => {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 尽力清理 */ }
    }
    fs.writeFileSync(file, '')
    let fd
    try { fd = fs.openSync(file, 'a') } catch { cleanup(); resolve(undefined); return }
    let child
    try {
      child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], {
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      })
    } catch {
      try { fs.closeSync(fd) } catch { /* 已关闭 */ }
      cleanup()
      resolve(undefined)
      return
    }
    // 子进程持有自己的句柄副本，父进程这份可以立刻关掉。
    try { fs.closeSync(fd) } catch { /* 已关闭 */ }
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanup()
      resolve(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已退出 */ }
      finish(undefined)
    }, QUERY_TIMEOUT_MS)
    child.on('error', () => finish(undefined))
    child.on('close', (code) => {
      if (code !== 0) { finish(undefined); return }
      let out = ''
      try { out = fs.readFileSync(file, 'utf8') } catch { /* 空输出 */ }
      finish(out.trim())
    })
  })
}

// Retry only unavailable queries, never substitute a PID or a different marker.
// A successful but different identity is returned immediately to fail comparisons.
export function queryWindowsIdentity(script, validate, run = runPowerShellSync) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = run(script)
      const value = typeof r?.stdout === 'string' ? r.stdout.trim() : ''
      if (r?.status === 0 && validate(value)) return value
    } catch { /* transient launch failure is not proof */ }
  }
  return null
}

/**
 * 同步跑一次 ps 查询（POSIX），返回 { status, stdout }，永不抛。
 * 与 PowerShell 版同口径走文件重定向：受限环境下管道可能被拒（EPERM），
 * 身份查询失败会让 broker 拒绝启动所有服务，不能把环境限制放大成整体不可用。
 * LC_ALL=C 钉死 lstart 的英文日期格式（否则本地化月份/星期会破坏校验与比对）。
 */
export function runPsSync(args) {
  return withTempFile((file, fd) => {
    let r
    try {
      r = spawnSync('ps', args, {
        stdio: ['ignore', fd, fd],
        timeout: QUERY_TIMEOUT_MS,
        env: { ...process.env, LC_ALL: 'C' },
      })
    } catch {
      return { status: -1, stdout: '' }
    }
    let out = ''
    try { out = fs.readFileSync(file, 'utf8') } catch { /* 读不到就当空 */ }
    return { status: r?.status ?? -1, stdout: out }
  })
}

/** macOS 进程创建身份：ps lstart（秒级创建时间，C locale 固定格式）。
 *  pid + 创建时间足以区分 PID 复用；重启后 PID 归零但日期不同，跨重启天然失配。
 *  run 可注入以便单测（不依赖真实 ps）。 */
export function darwinMarker(pid, run = runPsSync) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  const v = queryWindowsIdentity(
    ['-o', 'lstart=', '-p', String(pid)],
    value => /^[A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(value),
    run,
  )
  return v ? `darwin:${v}` : null
}

export function marker(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    if (process.platform === 'win32') {
      const v = queryWindowsIdentity(`$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().Ticks.ToString()`, value => /^\d+$/.test(value))
      return v ? `win:${v}` : null
    }
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      return fields[19] && boot ? `linux:${boot}:${fields[19]}` : null
    }
    if (process.platform === 'darwin') {
      return darwinMarker(pid)
    }
  } catch {}
  return null
}
/**
 * 异步版 marker：Windows 上用异步 spawn 调 PowerShell，避免 spawnSync 阻塞事件循环。
 * 返回格式与 marker() 完全一致，可与同步结果互相比对。
 *
 * 动机（2026-11-04 实测）：marker() 在 Windows 单次约 900ms，且 spawnSync 阻塞
 * 事件循环，导致 broker 并发拉起多个服务时完全串行化。异步版让多个身份查询并行。
 */
export async function markerAsync(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  /* 死 pid 短路：进程已不在就不必白烧 3 次 PowerShell（实测死 pid 查询约 600ms）。
   * absent 用 kill(pid,0)，ESRCH=确死；EPERM（活着但无权限）仍走查询。 */
  if (absent(pid)) return null
  if (process.platform !== 'win32') return marker(pid)
  const v = await queryWindowsIdentityAsync(
    `$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().Ticks.ToString()`,
    (value) => /^\d+$/.test(value),
  )
  return v ? `win:${v}` : null
}

/** 与 queryWindowsIdentity 同语义（最多 3 次重试），但用异步 spawn。 */
export async function queryWindowsIdentityAsync(script, validate, attemptLimit = 3) {
  for (let attempt = 0; attempt < attemptLimit; attempt++) {
    const value = await runPowerShellAsync(script)
    if (value !== undefined && validate(value)) return value
  }
  return null
}

export function absent(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return false } catch (e) { return e.code === 'ESRCH' }
}
export function receiptDir(discovery) { return `${discovery}.ownership` }
export function receiptPath(discovery, id) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/i.test(id)) throw new Error('invalid service id')
  return path.join(receiptDir(discovery), `${id}.json`)
}
export function writeReceipt(discovery, id, value) {
  const file = receiptPath(discovery, id)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
  fs.renameSync(tmp, file)
}
export function removeReceipt(discovery, id) {
  try { fs.unlinkSync(receiptPath(discovery, id)) } catch (e) { if (e.code !== 'ENOENT') throw e }
}

export function remainingReceipts(discovery) {
  try { return fs.readdirSync(receiptDir(discovery)).map(name => `ownership:${name}:unresolved`) }
  catch (e) { return e.code === 'ENOENT' ? ['ownership:missing'] : ['ownership:unreadable'] }
}

export function canConnect(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    const done = (ok) => { try { socket.destroy() } catch { /* 已销毁 */ } resolve(ok) }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

function portList(value) {
  return Object.values(value || {}).filter((port) => Number.isSafeInteger(port) && port > 0)
}

/**
 * A dead root alone cannot prove its descendants are gone, so a receipt is
 * normally kept as evidence. The exception we can verify: the root is absent
 * and none of the service's declared ports is listening. An orphan that no
 * longer serves the declared port cannot be the service we were asked to run.
 * Any listener on those ports keeps the receipt (fail closed).
 */
export async function receiptResolvable(receipt, ports) {
  if (!receipt) return false
  const list = portList(ports ?? receipt.ports)
  if (!list.length) return false
  /* 没有 pid 的收据只可能来自"写收据 → spawn 结果未知"的崩溃窗口。
   * 这类收据永远不会自己变得可解析（旧实现直接 return false ⇒ 该服务
   * 被永久挡住，每次启动都报「存在未解决的归属记录」）。判据只看端口：
   * 声明的端口全部无人监听 ⇒ 上一代没留下任何东西，收据可以作废。 */
  if (!Number.isSafeInteger(receipt.pid) || receipt.pid <= 0) {
    for (const port of list) if (await canConnect(port)) return false
    return true
  }
  if (!absent(receipt.pid)) return false
  for (const port of list) if (await canConnect(port)) return false
  return true
}

// Socket teardown can lag slightly behind process exit; give the OS a short,
// bounded window before declaring the port still owned by an unknown process.
export async function waitReceiptResolvable(receipt, ports, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await receiptResolvable(receipt, ports)) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}
