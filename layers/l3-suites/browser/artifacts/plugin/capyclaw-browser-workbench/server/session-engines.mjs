/**
 * 每会话一个浏览器引擎（F2：会话间彻底隔离）。
 *
 * 为什么需要它：以前全进程只有一个 Playwright 引擎，所有会话共用同一份标签页、
 * 动作队列与登录态——会话 A 的导航/点击会落在会话 B 正在看的页面上，跨会话串写。
 * 现在每个会话各持一个引擎（独立 profile/标签页/互斥队列），请求/工具调用发生时
 * 按「当前会话」现场解析，互不相干。
 *
 * 会话身份的唯一真源是 @capyclaw/document-workbench/session-context 的 AsyncLocalStorage：
 *   - HTTP 请求：createSessionDispatch 从 URL 的 /s/<sid> 段缝入；
 *   - 工具调用：bindToolsToCallerSession 从 exec.agent.session.id 缝入。
 * 解析顺序：当前会话（ALS）→ default。无会话身份时（standalone 开发态）落 default，
 * 行为与旧单引擎一致。
 *
 * 引擎是重资源（Playwright 上下文），所以懒创建：第一次用到某会话才拉起，
 * 且只 mkdir profile/screenshots，浏览器本体到首次 navigate 才启动（见 engine.mjs）。
 * 缓存的是 Promise<engine>：并发首请求共享同一次创建，不会重复拉起。
 */
import path from 'node:path'
import fs from 'node:fs'
import { currentSession } from '@capyclaw/document-workbench/session-context'

const DEFAULT_SESSION = 'default'
/* 会话 id 只允许安全字符（要当目录名），与 service-host 的 SESSION_PATH 同口径。 */
const SID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/

export function normalizeSessionId(value) {
  const sid = String(value == null ? '' : value).trim()
  return SID_RE.test(sid) ? sid : ''
}

/**
 * @param {object} options
 * @param {string} options.hostDir      宿主数据目录；每会话引擎落 <hostDir>/sessions/<sid>/
 * @param {object} [options.config]     resolveEngineConfig 的产物（各会话共用同一配置）
 * @param {Function} [options.createEngine] 引擎工厂（测试注入）；缺省=createBrowserEngine。
 *        缺省工厂用动态 import('./engine.mjs')：src/server 与产物 server/ 里引擎都在
 *        './engine.mjs'（build 把 src/mcp/engine.mjs 拷成 server/engine.mjs），动态 import
 *        让本模块在 src 下也能被独立 import（测试注入工厂时根本不触发缺省工厂）。
 */
export function createSessionEngines({ hostDir, config, createEngine }) {
  if (!hostDir) throw new Error('createSessionEngines: 缺少 hostDir')
  const make = createEngine
    || ((opts) => import('./engine.mjs').then((m) => m.createBrowserEngine(opts)))
  const cache = new Map() // sid → Promise<engine>
  const ready = new Map() // sid → engine（已就绪，供回收巡检；避免 await 创建中的 Promise）

  function forSession(value) {
    const key = normalizeSessionId(value) || DEFAULT_SESSION
    if (!cache.has(key)) {
      const engineHostDir = path.join(hostDir, 'sessions', key)
      let pending
      pending = Promise.resolve()
        .then(() => make({ hostDir: engineHostDir, config }))
        .then((engine) => { ready.set(key, engine); return engine })
        .catch((error) => {
          /* 创建失败不缓存坏结果：下次请求可重试（别把一个瞬态错误固化成永久坏会话）。 */
          if (cache.get(key) === pending) cache.delete(key)
          ready.delete(key)
          throw error
        })
      cache.set(key, pending)
    }
    return cache.get(key)
  }

  /** 当前会话的引擎（Promise）。工具端口/路由在请求发生时调用，ALS 已缝好会话。 */
  function current() {
    return forSession(currentSession())
  }

  /* ---- 资源回收（空闲 + LRU 上限）----
   * 引擎对象常驻缓存（保 profile / 标签日志 / 会话身份），回收只释放浏览器进程：
   *   ① 空闲：running 且超过 idleTimeoutMs 没人用、且没人在看（watching=0）→ suspend；
   *   ② LRU 上限：running 数超过 maxRunningEngines → 按最久未用 suspend 到上限。
   * 下次该会话再有请求时懒重启 + 恢复标签页（见 engine.mjs restoreJournal）。
   * 注入共享引擎（测试/旧装配）时按引擎对象去重，避免一个实例被当成多个计数。 */
  const cfg = config || {}
  const idleTimeoutMs = Number.isFinite(cfg.idleTimeoutMs) ? cfg.idleTimeoutMs : 1800000
  const maxRunning = Number.isFinite(cfg.maxRunningEngines) ? cfg.maxRunningEngines : 6
  const reapIntervalMs = Number.isFinite(cfg.reapIntervalMs) && cfg.reapIntervalMs > 0 ? cfg.reapIntervalMs : 30000

  let reaping = false
  async function reap() {
    /* 重入守卫：巡检是异步的（await suspend），定时器/手动触发可能叠在一起。
       叠跑会重复挂起同一引擎、并把 LRU 计数算乱。一次只跑一轮。 */
    if (reaping) return
    reaping = true
    try {
      const entries = []
      const seen = new Set()
      for (const engine of ready.values()) {
        if (seen.has(engine)) continue
        seen.add(engine)
        if (!engine || typeof engine.status !== 'function') continue
        let st
        try { st = engine.status() } catch { continue }
        if (st.running) entries.push({ engine, st })
      }
      const now = Date.now()
      const suspendable = (e) => typeof e.engine.suspend === 'function' && (e.st.watching || 0) === 0
      /* ① 空闲回收。扫描时的 lastActivity 可能已陈旧：真正挂起前再读一次新鲜状态，
         并把 ifIdleMs 传给引擎，让它在动作队列里挂起前二次复检（期间可能来了新动作）。 */
      if (idleTimeoutMs > 0) {
        for (const e of entries) {
          const last = Number(e.st.lastActivity) || 0
          if (!(last && now - last > idleTimeoutMs && suspendable(e))) continue
          let fresh
          try { fresh = e.engine.status() } catch { continue }
          const freshLast = Number(fresh.lastActivity) || 0
          if (!fresh.running || (fresh.watching || 0) !== 0) continue
          if (freshLast && Date.now() - freshLast <= idleTimeoutMs) continue
          try { await e.engine.suspend({ ifIdleMs: idleTimeoutMs }) } catch { /* 已退出 */ }
        }
      }
      /* ② LRU 上限：重新数 running（空闲回收可能已减），超限按最久未用挂起。 */
      if (maxRunning > 0) {
        const running = entries.filter((e) => { try { return e.engine.status().running } catch { return false } })
        if (running.length > maxRunning) {
          running.sort((a, b) => (Number(a.st.lastActivity) || 0) - (Number(b.st.lastActivity) || 0))
          let excess = running.length - maxRunning
          for (const e of running) {
            if (excess <= 0) break
            if (!suspendable(e)) continue
            /* 强制挂起前也看一眼是否刚被观看/使用，避免把正在用的页挂起。 */
            let fresh
            try { fresh = e.engine.status() } catch { continue }
            if (!fresh.running || (fresh.watching || 0) !== 0) continue
            try { await e.engine.suspend(); excess -= 1 } catch { /* 已退出 */ }
          }
        }
      }
    } finally {
      reaping = false
    }
  }

  let reapTimer = null
  if (idleTimeoutMs > 0 || maxRunning > 0) {
    reapTimer = setInterval(() => { reap().catch(() => {}) }, reapIntervalMs)
    reapTimer.unref?.()
  }

  /* ---- 磁盘回收：会话 profile 目录 TTL 清理 ----
   * 进程回收（reap）只挂起浏览器，<hostDir>/sessions/<sid>/ 的 profile 目录从不删，
   * 跨宿主重启越积越多（实测约 40 个陈旧目录）。这里按 mtime TTL 清理「不在本进程
   * 缓存里」的陈旧会话目录——本进程用过的会话常驻 cache，受保护不会被误删；
   * default / login-vault 是共享登录态，永不删。启动即扫一次清历史，之后慢周期巡检。 */
  const sessionDirTtlMs = Number.isFinite(cfg.sessionDirTtlMs) ? cfg.sessionDirTtlMs : 7 * 24 * 3600 * 1000
  const PROTECTED_DIRS = new Set([DEFAULT_SESSION, 'login-vault'])
  async function cleanupSessionDirs() {
    if (sessionDirTtlMs <= 0) return { removed: 0 }
    const sessionsRoot = path.join(hostDir, 'sessions')
    let names
    try { names = fs.readdirSync(sessionsRoot) } catch { return { removed: 0 } }
    const now = Date.now()
    let removed = 0
    for (const name of names) {
      if (PROTECTED_DIRS.has(name) || cache.has(name) || !SID_RE.test(name)) continue
      const full = path.join(sessionsRoot, name)
      try {
        const st = fs.statSync(full)
        if (!st.isDirectory()) continue
        if (now - st.mtimeMs > sessionDirTtlMs) {
          fs.rmSync(full, { recursive: true, force: true })
          removed += 1
        }
      } catch { /* 忽略单个目录失败 */ }
    }
    return { removed }
  }
  let dirCleanupTimer = null
  if (sessionDirTtlMs > 0) {
    cleanupSessionDirs().catch(() => {})
    dirCleanupTimer = setInterval(() => { cleanupSessionDirs().catch(() => {}) }, 3600000)
    dirCleanupTimer.unref?.()
  }

  /** 停服前挂起所有已创建的引擎（保留标签日志供下次恢复），避免僵尸浏览器进程。
   *  停服竞态：框架先调 beforeStop 再关 HTTP，await 期间仍可能有请求进来重建引擎。
   *  用 drain 循环把「await 期间新创建的」也扫掉（最多 5 轮，防持续流量下无限循环）；
   *  并发 closeAll 共享同一次 drain。drain 结束后缓存为空，后续请求仍可重建（既有语义）。 */
  let closingPromise = null
  function closeAll() {
    if (closingPromise) return closingPromise
    closingPromise = (async () => {
      try {
        if (reapTimer) { clearInterval(reapTimer); reapTimer = null }
        if (dirCleanupTimer) { clearInterval(dirCleanupTimer); dirCleanupTimer = null }
        for (let pass = 0; pass < 5; pass += 1) {
          const pending = [...cache.values()]
          cache.clear()
          ready.clear()
          if (pending.length === 0) break
          await Promise.all(pending.map(async (p) => {
            try {
              const engine = await p
              /* 停服走挂起（保标签日志）；假引擎无 suspend 时回落 close。 */
              if (typeof engine.suspend === 'function') await engine.suspend()
              else await engine.close()
            } catch { /* 浏览器已退出/创建失败时忽略 */ }
          }))
        }
        cache.clear()
        ready.clear()
      } finally {
        closingPromise = null
      }
    })()
    return closingPromise
  }

  return {
    forSession,
    current,
    closeAll,
    sessions: () => [...cache.keys()],
    /* 手动触发一次回收巡检（测试用；生产由定时器驱动）。 */
    reapNow: () => reap(),
    /* 手动触发一次会话目录磁盘清理（测试用；生产启动+慢周期驱动）。 */
    cleanupSessionDirsNow: () => cleanupSessionDirs(),
  }
}
