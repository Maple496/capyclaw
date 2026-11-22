/**
 * 文档 owner 租约：心跳由客户端定期 claim 续约，默认 TTL 10s。
 *
 * 标准语义（所有桥共用）：
 *   - epoch：每次所有权换人 +1；回执可带 epoch，旧 owner 的回执被丢弃（fencing）。
 *   - state：unclaimed / live / stale，status 直接给人看，不要求调用方自己算 age。
 *   - stale 的 owner 允许新页面直接抢占，不需要等旧页面 release。
 */

export const OWNER_TTL = 10

export function nowSeconds() {
  return Date.now() / 1000
}

/** 当前 owner 是否还活着（没有 owner / 超过 TTL 都不算）。 */
export function isOwnerLive(doc, now = nowSeconds(), ttl = OWNER_TTL) {
  const owner = doc && doc.owner
  return !!(owner && owner.id && now - (owner.ts || 0) <= ttl)
}

/** 当前 owner 是否是影子显示器（兜底无头渲染），而非真实用户窗口。
 *  影子礼貌 claim、不写单例键；真实窗口 force 抢占后影子经 'lost' 让位。 */
export function isShadowOwner(doc) {
  const owner = doc && doc.owner
  return !!(owner && owner.meta && owner.meta.shadow === true)
}

/**
 * 编辑器租约状态机：unclaimed（从未连）→ live（心跳有效）→ stale（心跳过期）。
 * 桥的 healthz / status 直接暴露它，调用方不必自己数 applied_seq 猜“桥断没断”。
 */
export function ownerState(doc, now = nowSeconds(), ttl = OWNER_TTL) {
  const owner = doc && doc.owner
  if (!owner || !owner.id) return 'unclaimed'
  return now - (owner.ts || 0) <= ttl ? 'live' : 'stale'
}

export function claimOwner(doc, id, force = false, meta = null, now = nowSeconds(), ttl = OWNER_TTL) {
  const current = doc.owner
  const incomingMeta = meta && typeof meta === 'object' && !Array.isArray(meta) && Object.keys(meta).length
    ? meta
    : null
  const currentMeta = current && current.meta && typeof current.meta === 'object' ? current.meta : null
  const stale = !current || now - (current.ts || 0) > ttl

  /* 真实窗口 > 影子显示器：影子只是兜底无头渲染，真实用户窗口一旦回来就应拿回所有权。
   * 否则「真实窗口 firstClaim 耗尽 → 睡眠超 TTL 被影子礼貌抢占 → 醒来只剩礼貌 claim
   * 永远被活影子拒绝 → 永久待命、本地编辑不回推」。这里把「活影子 + 上报能力的真实窗口」
   * 的礼貌 claim 视同 force：换人 epoch+1，影子经 fencing/'lost' 让位。
   * 仅对「上报 meta 且非 shadow」的来者生效——旧页面（无 meta）与影子互抢不触发。 */
  const currentIsShadow = !!(currentMeta && currentMeta.shadow === true)
  const incomingIsReal = !!(incomingMeta && incomingMeta.shadow !== true)
  const realReclaimsShadow = !force && !!current && current.id !== id && !stale && currentIsShadow && incomingIsReal

  /* 旧页面（不报 meta/能力）不能用 force 抢走已上报能力的页面；
   * 否则多个残留 tab 会轮流覆盖新编辑器的 state。 */
  if (force && current && current.id !== id && currentMeta && !incomingMeta && !stale) {
    return { ok: false, owner: current.id, changed: false, epoch: current.epoch | 0 }
  }

  if (force || realReclaimsShadow || !current || !current.id || current.id === id || stale) {
    const sameOwner = !!(current && current.id === id)
    /* 换人（或被 stale 抢占）→ epoch +1；同一人续约 epoch 不变。 */
    const epoch = (current && current.epoch ? current.epoch | 0 : 0) + (sameOwner ? 0 : 1)
    const next = { id, ts: now, epoch }
    /* 编辑器能力/版本随 claim 上报：工具可以据此判断“旧页面不支持某 op”。
     * 心跳 worker 只发 {id} 不带 meta，同人续约时必须保留已上报的能力。 */
    const nextMeta = incomingMeta || (sameOwner ? current.meta : null)
    if (nextMeta && typeof nextMeta === 'object' && !Array.isArray(nextMeta)) next.meta = nextMeta
    doc.owner = next
    return { ok: true, owner: id, changed: true, epoch }
  }
  return { ok: false, owner: current.id, changed: false, epoch: current.epoch | 0 }
}

export function releaseOwner(doc, id) {
  if (doc.owner && doc.owner.id === id) {
    delete doc.owner
    return true
  }
  return false
}

/**
 * owner 状态投影。保留 id/age/meta 的旧字段，叠加 epoch/state/live：
 *   - state：unclaimed / live / stale
 *   - live：布尔便捷位（等价 state === 'live'）
 *   - ttl：本桥的租约时长，便于调用方判断“多久没心跳算掉线”
 */
export function ownerStatus(doc, now = nowSeconds(), ttl = OWNER_TTL) {
  const owner = doc && doc.owner
  if (!owner || !owner.id) return null
  const age = Math.round((now - (owner.ts || 0)) * 100) / 100
  return {
    id: owner.id,
    age,
    epoch: owner.epoch | 0,
    live: age <= ttl,
    state: age <= ttl ? 'live' : 'stale',
    ttl,
    shadow: !!(owner.meta && owner.meta.shadow === true),
    ...(owner.meta ? { meta: owner.meta } : {}),
  }
}
