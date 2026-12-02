/**
 * 孤儿浏览器进程兜底。
 *
 * 宿主崩溃 / 被强杀时，Playwright 拉起的 Chromium 不会跟着死（尤其 Windows：
 * 杀父进程不连带子进程），残留进程还占着 profile 锁，让下一次
 * launchPersistentContext 直接失败。这里做兜底回收。
 *
 * 识别标记唯一且安全：进程命令行带 --user-data-dir=<本会话 profile 目录>。
 * 用户自己的 Chrome/Edge 不带这个路径，绝不会被误杀。
 *
 * 两档清理：
 *  - 常规清扫（force=false）：只杀「父进程已死」的真孤儿；别的活宿主正在用的
 *    浏览器不碰（启动前、服务启动时各扫一遍）。
 *  - 强制清扫（force=true）：启动撞 profile 锁（ProcessSingleton）时，把占用
 *    该 profile 的进程全部清掉再重试一次——profile 每会话独占，撞锁即冲突。
 *
 * 进程枚举按平台：Windows 走 CIM（Win32_Process），Linux 直读 /proc（不 spawn），
 * 其余 unix 走 ps。全部 best-effort：枚举/杀进程失败不阻塞浏览器启动。
 * 依赖可注入（spawnFn/killFn/fsImpl/platform），单测不碰真系统。
 */
import fs from 'node:fs'
import path from 'node:path'

/** profile 目录归一化：绝对路径；Windows 统一反斜杠 + 小写（命令行大小写不敏感）。 */
export function normalizeDir(p, platform = process.platform) {
  const resolved = path.resolve(String(p))
  return platform === 'win32' ? resolved.replace(/\//g, '\\').toLowerCase() : resolved
}

/**
 * 命令行是否带 --user-data-dir=<profileDir>（可带引号）。
 * 边界校验：目录后必须是引号/空白/结尾，避免 profile 与 profile2 前缀误匹配。
 */
export function holdsProfile(commandLine, profileDir, platform = process.platform) {
  if (!commandLine || !profileDir) return false
  const dir = normalizeDir(profileDir, platform)
  const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`--user-data-dir=["']?${escaped}(?=["'\\s]|$)`, platform === 'win32' ? 'i' : '')
  return re.test(String(commandLine))
}

/** 真孤儿判定：父进程不在活进程集合里（宿主已死）。无父进程信息也按孤儿处理。 */
export function isOrphan(proc, livePids) {
  const ppid = Number(proc && proc.ppid)
  if (!Number.isFinite(ppid) || ppid <= 0) return true
  return !livePids.has(ppid)
}

/** 启动报错是否「profile 被占」类（值得强制清扫后重试），而非缺浏览器等硬伤。 */
export function isProfileLockError(message) {
  return /ProcessSingleton|SingletonLock|profile.*in use|user data directory|existing browser session/i.test(String(message || ''))
}

/** Windows CIM JSON → [{pid,ppid,commandLine}]（单对象/数组都认；空命令行跳过）。 */
export function parseWindowsProcessJson(raw) {
  let data
  try { data = JSON.parse(String(raw)) } catch { return [] }
  const arr = Array.isArray(data) ? data : [data]
  const out = []
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue
    const pid = Number(item.ProcessId)
    if (!Number.isFinite(pid)) continue
    out.push({ pid, ppid: Number(item.ParentProcessId), commandLine: String(item.CommandLine || '') })
  }
  return out
}

/** ps -axo pid=,ppid=,command= 输出 → [{pid,ppid,commandLine}]。 */
export function parsePsOutput(raw) {
  const out = []
  for (const line of String(raw).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!m) continue
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), commandLine: m[3] })
  }
  return out
}

function collect(spawnFn, file, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let child
    try { child = spawnFn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }) } catch (e) { reject(e); return }
    let out = ''
    let done = false
    const finish = (fn, arg) => { if (!done) { done = true; clearTimeout(timer); fn(arg) } }
    const timer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ } finish(reject, new Error('process list timeout')) }, timeoutMs)
    timer.unref?.()
    child.on('error', (e) => finish(reject, e))
    child.stdout.on('data', (d) => { out += d })
    child.on('close', () => finish(resolve, out))
  })
}

/**
 * 平台进程操作面（可注入）。list() → [{pid,ppid,commandLine}]；kill(pid)。
 * selfPid 用于排除自身；pid<=4 的系统进程一律不碰。
 */
export function createProcessOps({
  platform = process.platform,
  spawnFn,
  killFn = (pid) => process.kill(pid, 'SIGKILL'),
  fsImpl = fs,
  selfPid = process.pid,
} = {}) {
  /* 进程执行端口由宿主注入（ctx.os.exec.spawn）：套件不直连 node:child_process。 */
  if (typeof spawnFn !== 'function') {
    throw new TypeError('createProcessOps: 需要进程执行端口（ctx.os.exec.spawn）')
  }
  async function list() {
    if (platform === 'win32') {
      const script = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'
      const raw = await collect(spawnFn, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
      return parseWindowsProcessJson(raw)
    }
    if (platform === 'linux') {
      const out = []
      let entries = []
      try { entries = fsImpl.readdirSync('/proc') } catch { return out }
      for (const name of entries) {
        if (!/^\d+$/.test(name)) continue
        try {
          const cmd = fsImpl.readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim()
          const status = fsImpl.readFileSync(`/proc/${name}/status`, 'utf8')
          const m = /PPid:\s*(\d+)/.exec(status)
          out.push({ pid: Number(name), ppid: m ? Number(m[1]) : NaN, commandLine: cmd })
        } catch { /* 进程刚退出/无权限：跳过 */ }
      }
      return out
    }
    const raw = await collect(spawnFn, 'ps', ['-axo', 'pid=,ppid=,command='])
    return parsePsOutput(raw)
  }
  return { platform, selfPid, list, kill: async (pid) => killFn(pid) }
}

/**
 * 清扫占用指定 profile 目录的浏览器进程。
 * force=false 只杀真孤儿（父进程已死）；force=true 杀全部占用者（撞锁兜底）。
 * 返回 {scanned, holders, killed:[pid...]}；任何失败都吞掉（best-effort）。
 */
export async function reapOrphanBrowsers({ profileDirs = [], processOps = null, force = false } = {}) {
  const out = { scanned: 0, holders: 0, killed: [] }
  const dirs = (profileDirs || []).filter(Boolean)
  if (!processOps || !dirs.length) return out
  let procs = []
  try { procs = await processOps.list() } catch { return out }
  out.scanned = procs.length
  const livePids = new Set(procs.map((p) => Number(p.pid)))
  const targets = []
  for (const proc of procs) {
    const pid = Number(proc.pid)
    if (!Number.isFinite(pid) || pid <= 4 || pid === processOps.selfPid) continue
    if (!dirs.some((d) => holdsProfile(proc.commandLine, d, processOps.platform))) continue
    targets.push(proc)
  }
  out.holders = targets.length
  for (const proc of targets) {
    if (!force && !isOrphan(proc, livePids)) continue
    try {
      await processOps.kill(Number(proc.pid))
      out.killed.push(Number(proc.pid))
    } catch { /* 已退出/无权限：忽略 */ }
  }
  return out
}
