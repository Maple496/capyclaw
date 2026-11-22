/**
 * 「显示即连接」编辑器租约标准模块。
 *
 * 活动权（claim）只存在于内部仲裁；不要把它渲染成 UI 状态。
 * 新打开的窗口强制抢占，旧窗口静默转入待命。
 */
import { tuning } from '../tuning.mjs'

/* 与文档 owner 租约（document-workbench OWNER_TTL）对齐为 10s：
 * 两条租约线共用「心跳 3s、TTL 10s」的并发协议，避免编辑器判活比文档慢半拍。 */
const DEFAULT_TTL = 10 // 秒

/**
 * 创建编辑器租约仲裁器。
 * @param {{ ttl?: number }} [opts]
 */
export function createEditorLease(opts = {}) {
  const ttl = Number(opts.ttl) || DEFAULT_TTL
  let owner = null // { id, ts }

  return {
    claim(id, force = false) {
      const now = Date.now() / 1000
      if (force || !owner || owner.id === id || now - owner.ts > ttl) {
        owner = { id, ts: now }
        return { ok: true, owner: id }
      }
      return { ok: false, owner: owner.id }
    },

    release(id) {
      if (owner && owner.id === id) owner = null
      return { ok: true }
    },

    isLive() {
      return !!owner && Date.now() / 1000 - owner.ts <= ttl
    },

    status() {
      return owner
        ? { owner: owner.id, age: Math.round((Date.now() / 1000 - owner.ts) * 100) / 100 }
        : null
    },

    async wait(o = {}) {
      const { leaseWaitPollMs: pollMs, leaseWaitTimeoutMs: defaultTimeoutMs } = tuning()
      const deadline = Date.now() + (o.timeoutMs || defaultTimeoutMs)
      while (true) {
        if (this.isLive()) return this.status()
        if (Date.now() >= deadline) {
          const hint = o.openHint ? `（打开 ${o.openHint}）` : ''
          const panel = o.panelHint || '编辑器面板'
          throw new Error(`${panel}尚未连接${hint}。页面加载后会自动连接，无需其他操作。`)
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs))
      }
    },
  }
}
