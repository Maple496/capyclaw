/**
 * 顶栏标签的唯一真源（宿主侧，单一写入者）。
 *
 * 规则先行（2026-11-25 重构，用户要求「用最简的规则，而不是不断加补丁」）：
 *   规则一：标签集合只有一份，只有宿主进程能写。窗口全是只读投影。
 *   规则二：只有 admit/close/move 三个动作能改它，admit 的来源必须属于白名单
 *           {user-open, user-create, agent, running}，其余一律拒绝。
 *           其中 running 是【宿主内部专用】来源（2026-11-25 用户新增规则：正在运行
 *           的会话一定要出现在顶栏）：只由宿主 running-tabs reconciler 写入，HTTP
 *           admit 端点拒绝客户端提交 running（见 host.mjs），客户端永远只用前三个。
 *
 * 这两条是结构约束，不是检查点：客户端没有集合、没有持久化、没有合并逻辑，
 * 因此「多窗口各存一份互相覆盖」「心跳自动纳入」这些历史事故在结构上写不出来。
 * running 来源与历史「第四来源 host」事故不同：它宿主-only、按真实 running 判定、
 * 无客户端轮询通道，且是用户当前对话明确授权的新规则（见根 AGENTS.md）。
 *
 * 存储：work-store 的 work_meta 单键（进程内唯一写入者，天然原子）。
 * 无 work-store 时降级为进程内内存（仍单一写入者，只是重启不保留）。
 */

/** 加入来源白名单（用户规则）。running 为宿主内部专用（running-tabs reconciler），
 *  客户端经 HTTP 提交 running 会被 host.mjs 拒绝；前三个是客户端可用的人为/派发来源。 */
export const TAB_SOURCES = ['user-open', 'user-create', 'agent', 'running']

const META_KEY = 'session-tabs:v1'
const MAX_TABS = 500

function readIds(getMeta) {
  if (typeof getMeta !== 'function') return null
  const rec = getMeta(META_KEY, null)
  /* 无持久化面/无记录 ⇒ null（表示「别覆盖内存」）；有记录但 ids 坏 ⇒ []。 */
  if (rec === null || rec === undefined) return null
  const ids = Array.isArray(rec.ids) ? rec.ids : []
  const out = []
  for (const id of ids) {
    const s = String(id || '')
    if (s && out.indexOf(s) < 0) out.push(s)
  }
  return out
}

/**
 * @param {{getMeta?:Function, setMeta?:Function}} store work-store 的 KV 面（可缺席）
 */
export function createTabStore(store = {}) {
  const getMeta = typeof store.getMeta === 'function' ? store.getMeta : null
  const setMeta = typeof store.setMeta === 'function' ? store.setMeta : null
  let memory = readIds(getMeta) || []
  let rev = 0

  const load = () => {
    const persisted = readIds(getMeta)
    if (persisted) memory = persisted
    return memory
  }
  const save = (ids) => {
    memory = ids
    rev += 1
    if (setMeta) setMeta(META_KEY, { v: 1, ids })
    return ids
  }

  return {
    /** 当前标签序（只读投影的唯一来源）。 */
    list() {
      return { ids: load().slice(), rev }
    },

    /** 纳入：来源必须合法。已在集合内 ⇒ 幂等成功（不改序）。 */
    admit(id, source) {
      const sid = String(id || '')
      const src = String(source || '')
      if (!sid) return { ok: false, error: '需要 sessionId' }
      if (TAB_SOURCES.indexOf(src) < 0) {
        return { ok: false, error: `非法来源：${src || '(缺失)'}；只允许 ${TAB_SOURCES.join('/')}` }
      }
      const ids = load()
      if (ids.indexOf(sid) >= 0) return { ok: true, ids: ids.slice(), changed: false }
      const next = ids.concat([sid])
      if (next.length > MAX_TABS) next.splice(0, next.length - MAX_TABS)
      save(next)
      return { ok: true, ids: next.slice(), changed: true }
    },

    /** 人为关闭：唯一移除路径。 */
    close(id) {
      const sid = String(id || '')
      const ids = load()
      const at = ids.indexOf(sid)
      if (at < 0) return { ok: true, ids: ids.slice(), changed: false }
      const next = ids.slice()
      next.splice(at, 1)
      save(next)
      return { ok: true, ids: next.slice(), changed: true }
    },

    /** 拖拽排序：序真源在此。 */
    move(id, toIndex) {
      const sid = String(id || '')
      const ids = load()
      const from = ids.indexOf(sid)
      if (from < 0) return { ok: false, error: '未受管的会话' }
      const to = Math.max(0, Math.min(ids.length - 1, Number(toIndex) || 0))
      if (to === from) return { ok: true, ids: ids.slice(), changed: false }
      const next = ids.slice()
      next.splice(from, 1)
      next.splice(to, 0, sid)
      save(next)
      return { ok: true, ids: next.slice(), changed: true }
    },
  }
}