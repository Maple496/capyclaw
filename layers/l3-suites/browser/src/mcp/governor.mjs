/**
 * 礼貌调度器（单一真源）：把「像攻击的流量形状」在引擎侧就消掉。
 *
 * 为什么需要：无头浏览器本身不犯法，但「同一主机 0 间隔连发导航」「一秒几十个动作」
 * 「被 429/风控打了还立刻重试」这三种形状，和脚本攻击/爬虫在服务器日志里长得一样。
 * 站点的人机验证与封禁大多是对这种形状的反应，而不是对某一次点击的反应。
 *
 * 三条规则（都可配置、可关）：
 *  1. 每主机导航间隔：两次「发起导航」之间至少 navGapMs + [0, navGapJitterMs) 的随机量。
 *     间隔带抖动是为了不留下机械等距的时间序列指纹。
 *  2. 全局导航并发上限：跨会话共享（同进程所有引擎），避免 N 个会话同时打一个主机。
 *     标签恢复也走这里——重启时一次性并发恢复 6 个同主机页正是典型的突发形状。
 *  3. 风险退避：收到 429/503、识别人机验证、被踢到登录页 → 该主机指数退避
 *     （base * 2^(level-1)，封顶 backoffMaxMs）；干净的成功导航让 level 逐级回落。
 *     退避期间的新导航会等到退避结束，而不是继续撞墙。
 * 另加每引擎动作限速：滑动窗口内超过 actionRate 个工具动作就插等待（不报错），
 * 单动作延迟不变，只有「连发」才被压速。
 *
 * 时钟/睡眠/随机都注入，便于用假时钟做确定性单测。
 */

export const GOVERNOR_DEFAULTS = Object.freeze({
  polite: true,
  navGapMs: 900,
  navGapJitterMs: 400,
  maxConcurrentNav: 2,
  actionRate: 8,
  backoffBaseMs: 4000,
  backoffMaxMs: 60000,
  /* 主机状态 TTL：level=0、无退避、且 lastStart 早于 now-TTL 的条目会被修剪，
     防止长时间运行的进程里 hosts Map 随访问过的域名无界增长。0 = 不修剪。 */
  hostTtlMs: 600000,
})

/* 跨引擎共享的主机状态：同进程里所有会话的导航都受同一份间隔/并发/退避约束。 */
const sharedState = { hosts: new Map(), inflight: 0 }

export function hostOf(url) {
  try { return new URL(String(url || '')).host.toLowerCase() } catch { return '' }
}

const defaultSleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (typeof t.unref === 'function') t.unref() })

export function createGovernor(config = {}, deps = {}) {
  const cfg = { ...GOVERNOR_DEFAULTS, ...config }
  const now = deps.now || Date.now
  const sleep = deps.sleep || defaultSleep
  const rng = deps.rng || Math.random
  const shared = deps.shared || sharedState
  const enabled = cfg.polite !== false
  const gap = Math.max(0, Number(cfg.navGapMs) || 0)
  const jitter = Math.max(0, Number(cfg.navGapJitterMs) || 0)
  const maxNav = Math.max(0, Number(cfg.maxConcurrentNav) || 0)
  const rate = Math.max(0, Number(cfg.actionRate) || 0)
  const base = Math.max(0, Number(cfg.backoffBaseMs) || 0)
  const cap = Math.max(0, Number(cfg.backoffMaxMs) || 0)
  const hostTtl = Math.max(0, Number(cfg.hostTtlMs) || 0)

  const stats = { navWaits: 0, navWaitMs: 0, actionWaits: 0, actionWaitMs: 0, backoffs: 0, throttledNavs: 0 }
  const stamps = []

  function hostState(host) {
    let st = shared.hosts.get(host)
    if (!st) {
      st = { lastStart: 0, backoffUntil: 0, level: 0 }
      shared.hosts.set(host, st)
    }
    return st
  }

  /* 修剪闲置主机条目：只删「无退避级、退避窗口已过、且最近一次发起导航早于 TTL」的，
     活跃/被退避/刚被预订了未来时刻的主机一律保留。best-effort，不影响正确性。 */
  function pruneHosts() {
    if (hostTtl <= 0) return
    const t = now()
    for (const [host, st] of shared.hosts) {
      if (st.level === 0 && st.backoffUntil <= t && st.lastStart < t - hostTtl) shared.hosts.delete(host)
    }
  }

  /** 等到可以发起导航：并发槽 → 主机间隔+抖动 → 退避窗口。返回 slot 供 report/release。 */
  async function acquireNav(url) {
    const host = hostOf(url)
    const slot = { host, waitedMs: 0, released: false }
    if (!enabled || !host) return slot
    pruneHosts()
    const st = hostState(host)
    const started = now()
    /* 并发槽：轮询等待（50ms 粒度）。check 与 +1 之间无 await，单线程下原子占槽，
       杜绝多个协程同时通过 check 导致 inflight 超过 maxNav。占槽后才去等间隔/退避。 */
    if (maxNav > 0) {
      while (shared.inflight >= maxNav) await sleep(50)
    }
    shared.inflight += 1
    const extra = jitter > 0 ? Math.floor(rng() * jitter) : 0
    /* 原子预订一个「发起时刻」：把 st.lastStart 直接设为未来时刻，后来的同主机请求
       会基于它再叠加间隔，从而排队而非同时发。check 与写之间无 await，单线程原子。 */
    const start = Math.max(now(), st.lastStart + gap + extra, st.backoffUntil)
    st.lastStart = start
    /* 等到预订时刻；等待期间退避窗口可能被 reportNav 推后，需循环复检。 */
    for (;;) {
      const wait = Math.max(start, st.backoffUntil) - now()
      if (wait <= 0) break
      await sleep(wait)
    }
    slot.waitedMs = now() - started
    if (slot.waitedMs > 0) {
      stats.navWaits += 1
      stats.navWaitMs += slot.waitedMs
      if (st.backoffUntil > started) stats.throttledNavs += 1
    }
    return slot
  }

  /** 导航结果回报：风险信号升级退避，干净成功逐级回落。必须在 release 前调用。 */
  function reportNav(slot, outcome = {}) {
    if (!enabled || !slot || !slot.host) return
    const st = hostState(slot.host)
    const status = Number(outcome.status) || 0
    const risky = status === 429 || status === 503 || !!outcome.challenge || !!outcome.login
    if (risky) {
      st.level = Math.min(st.level + 1, 12)
      const delay = cap > 0 ? Math.min(base * Math.pow(2, st.level - 1), cap) : base * Math.pow(2, st.level - 1)
      st.backoffUntil = Math.max(st.backoffUntil, now() + delay)
      stats.backoffs += 1
    } else if (st.level > 0) {
      st.level -= 1
      if (st.level === 0) st.backoffUntil = 0
    }
  }

  function releaseNav(slot) {
    if (!slot || slot.released) return
    slot.released = true
    if (enabled && slot.host) shared.inflight = Math.max(0, shared.inflight - 1)
  }

  /** 包一层：acquire → fn → report(由 classify 提取风险) → release，异常也保证释放。 */
  async function withNavigation(url, fn, classify) {
    const slot = await acquireNav(url)
    try {
      const out = await fn()
      let outcome = {}
      if (typeof classify === 'function') {
        try { outcome = classify(out) || {} } catch { outcome = {} }
      }
      reportNav(slot, outcome)
      return out
    } catch (error) {
      /* 导航抛错（超时/断网）不算风险信号：不退避，避免把慢站误判成攻击目标。 */
      reportNav(slot, {})
      throw error
    } finally {
      releaseNav(slot)
    }
  }

  /** 每引擎动作限速：1 秒滑动窗口超过 rate 就等到最旧的那次出窗。 */
  async function paceAction() {
    if (!enabled || rate <= 0) return 0
    const t = now()
    while (stamps.length && t - stamps[0] >= 1000) stamps.shift()
    let waited = 0
    if (stamps.length >= rate) {
      const wait = stamps[0] + 1000 - t
      if (wait > 0) {
        await sleep(wait)
        waited = wait
        stats.actionWaits += 1
        stats.actionWaitMs += wait
      }
      const t2 = now()
      while (stamps.length && t2 - stamps[0] >= 1000) stamps.shift()
    }
    stamps.push(now())
    return waited
  }

  function snapshot() {
    pruneHosts()
    const hosts = {}
    for (const [host, st] of shared.hosts) {
      if (st.level > 0 || st.backoffUntil > now()) hosts[host] = { level: st.level, backoffMs: Math.max(0, st.backoffUntil - now()) }
    }
    return { enabled, inflight: shared.inflight, hosts, ...stats }
  }

  return { acquireNav, reportNav, releaseNav, withNavigation, paceAction, stats: snapshot }
}
