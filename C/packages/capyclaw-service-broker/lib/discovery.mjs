/**
 * discovery 注册表：中间件运行事实的唯一落点。
 *
 * 形状（~/.dsh/services.json）：
 *   {
 *     "version": 1,
 *     "updatedAt": "2026-11-01T…",
 *     "services": {
 *       "<id>": { id, state, url, pid, ports, specHash, keepAlive, startedAt }
 *     }
 *   }
 *
 * 口径：损坏 = 空表（诚实降级，不阻塞）；原子写（唯一 tmp + rename，
 * tmp 名带随机段——同进程并发写不会互抢同一个 tmp）。
 */
import { readFile, rename, writeFile, mkdir, open, unlink } from 'node:fs/promises'
import path from 'node:path'

/** 每个注册表文件一条写队列：整文件读改写串行化，杜绝并发互相覆盖。 */
const _writeQueues = new Map()

function enqueueWrite(filePath, task) {
  const key = path.resolve(filePath).toLowerCase()
  const prev = _writeQueues.get(key) || Promise.resolve()
  const run = prev.then(task, task)
  _writeQueues.set(key, run.then(() => {}, () => {}))
  return run
}

export async function loadDiscovery(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'))
  } catch {
    return null
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Windows 上并发读/写会让 rename 偶发 EPERM/EBUSY（实测双进程 RMW 失败率 17-27%）。
 *  指数退避重试，而不是让一次偶发碰撞把整个 up 打成失败（P1-2）。 */
async function renameWithRetry(tmp, filePath, attempts = 6) {
  let lastErr
  for (let i = 0; i < attempts; i++) {
    try { await rename(tmp, filePath); return } catch (err) {
      lastErr = err
      if (err.code !== 'EPERM' && err.code !== 'EBUSY' && err.code !== 'EACCES') throw err
      await sleep(20 * 2 ** i)
    }
  }
  throw lastErr
}

export function saveDiscovery(filePath, data) {
  return enqueueWrite(filePath, async () => {
    await mkdir(path.dirname(filePath), { recursive: true })
    const tmp = path.join(
      path.dirname(filePath),
      `.${path.basename(filePath)}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`)
    await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
    try {
      await renameWithRetry(tmp, filePath)
    } catch (err) {
      try { await unlink(tmp) } catch { /* 尽力清理 */ }
      throw err
    }
  })
}

/* ---- 跨进程注册表锁（P1-2：embedded + standalone / 双 profile 共享同一 services.json） ---- */

const LOCK_STALE_MS = 15000
const LOCK_WAIT_MS = 10000
const LOCK_RETRY_MS = 40

function holderAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return err.code === 'EPERM' }
}

/** 以锁文件串行化「读-改-写」跨进程临界区：'wx' 独占创建，持有者死亡或超时视为陈旧可抢占。
 *  进程内已有 _regLock 串行，这里只补跨进程一段；临界区应短（仅注册表 IO）。 */
export async function withDiscoveryLock(filePath, fn) {
  const lockPath = `${filePath}.lock`
  await mkdir(path.dirname(filePath), { recursive: true })
  const deadline = Date.now() + LOCK_WAIT_MS
  let fd = null
  for (;;) {
    try {
      fd = await open(lockPath, 'wx')
      await fd.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }))
      break
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      let holder = null
      try { holder = JSON.parse(await readFile(lockPath, 'utf8')) } catch { /* 损坏视为陈旧 */ }
      const stale = !holder || !holderAlive(holder.pid) || (Date.now() - (holder.at || 0) > LOCK_STALE_MS)
      if (stale) { try { await unlink(lockPath) } catch { /* 已被他方抢占 */ } continue }
      if (Date.now() >= deadline) throw new Error(`discovery 注册表锁等待超时（${lockPath}），请稍后重试`)
      await sleep(LOCK_RETRY_MS)
    }
  }
  try {
    return await fn()
  } finally {
    try { await fd.close() } catch { /* 已关闭 */ }
    try { await unlink(lockPath) } catch { /* 已被抢占/清理 */ }
  }
}
