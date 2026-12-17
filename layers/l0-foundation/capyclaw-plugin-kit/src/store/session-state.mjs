/**
 * 会话状态模块：**一个 JSON 文件、两个命名空间**，没有数据库、没有服务。
 *
 *   <DSH_HOME>/capyclaw/session-state.json
 *   {
 *     "v": 1,
 *     "meta": {
 *       "session-mode:<会话id>": { kind, claimedAt, claimedBy, explicit? },
 *       "session-tabs:v1": { ids: [...], rev: n }
 *     }
 *   }
 *
 * 为什么是一个模块而不是一个插件：这份状态只有两件小事需要跨插件共享——
 *   1. 会话模式锁（`session-mode:<sid>`）：一旦认领终生固化；
 *   2. 宿主级小元数据（`session-tabs:v1`）：顶栏标签集合。
 * 作品正文不在这里：PPT/Canvas 文档在各自套件的会话目录里
 * （`<DSH_HOME>/ppt-sessions/<sid>/deck.json`、`<DSH_HOME>/canvas-sessions/<sid>/state.json`）。
 *
 * 并发模型：写入走 `withFileLock`（跨进程，pid 死亡可回收）+ 原子 rename，
 * 每次写前重新读盘，因此多进程/多插件实例不会互相覆盖。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { sleepSync, withFileLock, writeJsonAtomic } from '../util/fs-lock.mjs'

export const SESSION_STATE_FILE = 'session-state.json'

const MODE_PREFIX = 'session-mode:'
const KIND_RE = /^[a-z][a-z0-9_-]{0,31}$/
const EMPTY = () => ({ v: 1, meta: {} })

const now = () => new Date().toISOString()

/** 状态文件位置：显式 file > 显式 dir > `<DSH_HOME>/capyclaw/`。 */
export function sessionStatePath(config = {}) {
  const explicit = String(config.file || '').trim()
  if (explicit) return path.resolve(explicit)
  const dir = String(config.dir || '').trim()
  if (dir) return path.join(path.resolve(dir), SESSION_STATE_FILE)
  const home = String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'capyclaw', SESSION_STATE_FILE)
}

function readState(file) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return EMPTY()
    throw error
  }
  try {
    const parsed = JSON.parse(raw)
    const state = parsed && typeof parsed === 'object' ? parsed : EMPTY()
    if (!state.meta || typeof state.meta !== 'object' || Array.isArray(state.meta)) state.meta = {}
    if (!state.v) state.v = 1
    return state
  } catch {
    // 坏文件不静默覆盖：挪开留证据，然后从空状态继续。
    const quarantine = `${file}.corrupt-${Date.now()}`
    try { fs.renameSync(file, quarantine) } catch { /* 隔离失败也继续 */ }
    console.error(`[session-state] 状态文件损坏，已隔离到 ${quarantine}`)
    return EMPTY()
  }
}

/**
 * 打开一份会话状态。
 * @param {object} [config] `{ file?, dir?, lockTimeoutMs? }`；缺省用 DSH_HOME。
 * @returns 读/写会话模式与宿主元数据的方法集合。
 */
export function openSessionState(config = {}) {
  const file = sessionStatePath(config)
  const lockFile = `${file}.lock`
  const lockOpts = Number.isFinite(config.lockTimeoutMs) ? { timeoutMs: config.lockTimeoutMs } : {}
  /* 读缓存：按文件 mtime/size 判失效，避免每次工具判定都 readFileSync + JSON.parse 整文件。
   * 写入路径（本实例或其它进程）会改变 mtime，从而触发重读。 */
  let cache = null
  /* 进程内可观测的写版本号：本实例写入 + 检测到外部文件变化都会 +1。
   * mode-gate 等读取方用它判断「未锁定」缓存是否仍然有效，不必每步读盘。 */
  let revision = 0
  /* 已确认成功的模式认领（终生固化，命中后连 stat 都省掉）。写 meta 时保守清空。 */
  const claimCache = new Map()

  function stamp() {
    try {
      const st = fs.statSync(file, { bigint: true })
      return `${st.mtimeNs}:${st.size}`
    } catch (error) {
      return error.code === 'ENOENT' ? 'missing' : `error:${error.code}`
    }
  }

  function read() {
    const nowStamp = stamp()
    if (cache && cache.stamp === nowStamp) return cache.state
    if (cache) revision += 1 // 文件被外部改动过
    const state = readState(file)
    cache = { stamp: stamp(), state }
    return state
  }

  /** 读–改–写：锁内重新读盘 → 改副本 → 原子落盘。 */
  function mutate(fn) {
    return withFileLock(lockFile, () => {
      const state = read()
      /* 浅拷贝即可：调用方只改 meta 顶层键（模式记录/标签等），不必整树深拷贝。 */
      const draft = { ...state, meta: { ...state.meta } }
      if (!draft.meta || typeof draft.meta !== 'object') draft.meta = {}
      const out = fn(draft)
      draft.v = draft.v || 1
      draft.updatedAt = now()
      writeJsonAtomic(file, draft)
      cache = { stamp: stamp(), state: draft }
      revision += 1
      return out
    }, lockOpts)
  }

  function getMeta(key, fallback = null) {
    const k = String(key || '')
    if (!k) return fallback
    const state = read()
    return Object.prototype.hasOwnProperty.call(state.meta, k) ? state.meta[k] : fallback
  }

  function setMeta(key, value) {
    const k = String(key || '')
    if (!k) throw new Error('setMeta 需要 key')
    claimCache.clear()
    return mutate((draft) => { draft.meta[k] = value; return value })
  }

  function deleteMeta(key) {
    const k = String(key || '')
    if (!k) return false
    claimCache.clear()
    return mutate((draft) => { const had = k in draft.meta; delete draft.meta[k]; return had })
  }

  /** 读会话已固化的模式：{kind, claimedAt, claimedBy, explicit?} 或 null（未认领）。 */
  function getSessionMode(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return null
    return getMeta(MODE_PREFIX + sid, null)
  }

  /**
   * 认领/校验会话模式（终生固化、同种类只升不降）。
   *   {ok:true, kind, fresh, explicit}    未认领→认领成功；或已固化为本种类→放行
   *   {ok:false, kind, lockedTo}          已固化为别的种类→硬拒
   *   {ok:true, kind, skipped:true}       无会话身份→不启用
   */
  function claimSessionMode(sessionId, kind, claimedBy = '', opts = {}) {
    const sid = String(sessionId || '')
    const k = String(kind || '')
    if (!sid) return { ok: true, kind: k, skipped: true }
    if (!k) throw new Error('claimSessionMode 需要 kind')
    if (!KIND_RE.test(k)) {
      throw new Error(`claimSessionMode kind 非法: "${k}"（仅小写字母/数字/-/_，字母开头，长度≤32）`)
    }
    const explicit = !!(opts && opts.explicit)
    /* 快速路径 1：本进程已确认过的认领（模式终生固化，重复写工具调用不再落盘/加锁）。 */
    const cached = claimCache.get(sid)
    if (cached && cached.kind === k && (!explicit || cached.explicit)) {
      return { ok: true, kind: k, fresh: false, explicit: cached.explicit }
    }
    /* 快速路径 2：读盘确认已是本种类（其它进程先认领的）；不需要写就不进锁。 */
    const seen = read().meta[MODE_PREFIX + sid] || null
    if (seen && seen.kind && seen.kind !== k) {
      return { ok: false, kind: k, lockedTo: seen.kind, claimedAt: seen.claimedAt }
    }
    if (seen && seen.kind === k && (!explicit || seen.explicit)) {
      const rec = { kind: k, explicit: !!seen.explicit }
      claimCache.set(sid, rec)
      return { ok: true, kind: k, fresh: false, explicit: rec.explicit }
    }
    return mutate((draft) => {
      const cur = draft.meta[MODE_PREFIX + sid] || null
      if (cur && cur.kind && cur.kind !== k) {
        return { ok: false, kind: k, lockedTo: cur.kind, claimedAt: cur.claimedAt }
      }
      if (!cur) {
        const rec = { kind: k, claimedAt: now(), claimedBy: String(claimedBy || '') }
        if (explicit) rec.explicit = true
        draft.meta[MODE_PREFIX + sid] = rec
        claimCache.set(sid, { kind: k, explicit: !!explicit })
        return { ok: true, kind: k, fresh: true, explicit }
      }
      if (explicit && !cur.explicit) draft.meta[MODE_PREFIX + sid] = { ...cur, explicit: true }
      claimCache.set(sid, { kind: k, explicit: !!(cur.explicit || explicit) })
      return { ok: true, kind: k, fresh: false, explicit: !!(cur.explicit || explicit) }
    })
  }

  function listSessionModes() {
    const state = read()
    const out = []
    for (const [key, rec] of Object.entries(state.meta)) {
      if (!key.startsWith(MODE_PREFIX)) continue
      out.push({ sessionId: key.slice(MODE_PREFIX.length), ...(rec && typeof rec === 'object' ? rec : {}) })
    }
    return out
  }

  function stats() {
    const state = read()
    let bytes = 0
    try { bytes = fs.statSync(file).size } catch { /* 尚未落盘 */ }
    return { file, bytes, modes: listSessionModes().length, metaKeys: Object.keys(state.meta).length }
  }

  return {
    file,
    getMeta,
    setMeta,
    deleteMeta,
    getSessionMode,
    claimSessionMode,
    listSessionModes,
    stats,
    version() { return revision },
    /** 兼容旧调用方：没有连接可关，落盘即持久。 */
    close() { return { ok: true } },
  }
}

let shared = null

/**
 * 进程级共享实例（同一 DSH_HOME 下所有插件共用一份状态）。
 * @param {object} [config] 仅首次调用生效，见 {@link openSessionState}。
 */
export function sessionState(config) {
  if (!shared) shared = openSessionState(config || {})
  return shared
}

/** 测试用：丢掉共享实例，让下次 `sessionState()` 重新读盘。 */
export function resetSessionState() {
  shared = null
}

/** 进程内等待锁的兜底睡眠导出（供调用方在自旋场景复用）。 */
export { sleepSync }
