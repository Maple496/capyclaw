/* 单实例锁：确保同一时间只有一个 dsh 实例运行。
 *
 * 旧实现是 existsSync → writeFileSync 的两步锁（TOCTOU），且只存 PID：
 * 两个进程可同时拿到锁；PID 被系统复用后会把新进程当成旧实例，启动被永久拒绝。
 * 现在：
 *   - 用 open('wx') 原子创建，锁内写 { pid, token, timestamp }；
 *   - 只有 token 仍是自己的才在退出时删除（不会误删接管者的锁）；
 *   - 空/损坏的锁文件给写锁者一个短暂宽限窗口，不立刻当陈旧抢走；
 *   - 进程已死才回收；不确定/解析失败且过了宽限才回收。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

/* 缺省锁文件落调用目录（npm 安装形态下包目录不宜写状态）；调用方通常显式传路径。 */
const LOCK_FILE = path.join(process.cwd(), '.dsh-instance.lock')
const EMPTY_LOCK_GRACE_MS = 2000

const sleepCell = new Int32Array(new SharedArrayBuffer(4))
function sleepSync(ms) {
  try { Atomics.wait(sleepCell, 0, 0, ms) } catch { /* 不支持就忙等一轮 */ }
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

function inspectLock(lockFile) {
  let raw
  let stat
  try {
    raw = fs.readFileSync(lockFile, 'utf8')
    stat = fs.statSync(lockFile)
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false }
    return { exists: true, raw: null, parsed: null, ageMs: 0, unreadable: true }
  }
  let parsed = null
  try { parsed = JSON.parse(raw) } catch { /* 空/半写 */ }
  return { exists: true, raw, parsed, ageMs: Math.max(0, Date.now() - stat.mtimeMs) }
}

export function acquireLock(lockFile = LOCK_FILE) {
  const token = crypto.randomBytes(12).toString('hex')
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true })
    for (let attempt = 0; attempt < 8; attempt += 1) {
      let fd = null
      try {
        fd = fs.openSync(lockFile, 'wx', 0o600)
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, timestamp: Date.now() }))
        try { fs.fsyncSync(fd) } catch { /* 部分文件系统不支持 */ }
        fs.closeSync(fd)
        fd = null
        const cleanup = () => {
          try {
            const data = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
            if (data?.token === token) fs.unlinkSync(lockFile)
          } catch { /* 已删/被接管/不可读 */ }
        }
        process.on('exit', cleanup)
        process.on('SIGINT', () => { cleanup(); process.exit(0) })
        process.on('SIGTERM', () => { cleanup(); process.exit(0) })
        return true
      } catch (error) {
        if (fd !== null) { try { fs.closeSync(fd) } catch { /* 忽略 */ } }
        if (error.code !== 'EEXIST') throw error
      }

      const info = inspectLock(lockFile)
      if (!info.exists) continue // 刚被释放：立刻重试
      if (info.unreadable) return false
      if (info.parsed) {
        if (pidAlive(info.parsed.pid)) {
          console.error(`✗ 另一个实例正在运行 (PID ${info.parsed.pid})`)
          console.error(`如果确认没有运行，删除: ${lockFile}`)
          return false
        }
        /* 持有者已死：回收。删除前确认锁没被换掉（避免删掉新实例刚建的锁）。 */
        try {
          if (fs.readFileSync(lockFile, 'utf8') === info.raw) fs.unlinkSync(lockFile)
        } catch { /* 已被他方处理 */ }
        continue
      }
      /* 空/半写文件：给正在写入的持有者一个宽限窗口，超过后才按陈旧回收。 */
      if (info.ageMs < EMPTY_LOCK_GRACE_MS) {
        sleepSync(50)
        continue
      }
      try {
        if (fs.readFileSync(lockFile, 'utf8') === info.raw) fs.unlinkSync(lockFile)
      } catch { /* 已被他方处理 */ }
    }
    console.error('✗ 获取锁失败：锁文件持续被占用')
    return false
  } catch (e) {
    console.error('获取锁失败:', e.message)
    return false
  }
}
