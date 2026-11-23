/**
 * work-store → ddr0 画廊桥接（本地作品浏览前端的后端）。
 *
 * 设计原则：
 *  - 前端原样复用 ddr0 单文件 SPA（static/index.html），不改不加料；
 *  - 完全离线、完全本地：数据只来自 work-store 的 SQLite（~/.dsh/works），不出网；
 *  - 免登录 / 免权限 / 免好友关系：auth/gate/社交由 mirror 的 guest/空载荷桩掉，
 *    本桥只供 SPA 真正需要的面——列表 / 详情 / 装饰器代码 / viewSource / .works 包；
 *  - PPT 作品按 ddr0 本来的机制呈现：作品声明 view.decorator 钉住 PPTist 只读放映
 *    装饰器（WORKS-3686），幻灯片数据走 view.source 分节（WORKFLOW-SOURCE）。
 *
 * 分层（STANDARD v2 附录 A）：
 *  - wire 契约（字段映射 / 频道分类 / 分节标记）→ lib/wire.mjs（与本地 JSON 库共源）；
 *  - mirror 清单索引 / 代码包读取 → lib/mirror-index.mjs（与 mirror.mjs 共读）；
 *  - 原子写 → lib/atomic.mjs（与 store.mjs 共用，不再各造轮子）。
 * 本模块只保留桥接状态：只读句柄、数字 id ↔ work-store id 映射、标题解析缓存。
 * 只读 work-store，不写业务数据；唯一持久化的是 id 映射（ddr0 SPA 按数字 id 路由）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createWorkStore } from '@capyclaw/work-store/src'
import { writeJsonAtomic } from './atomic.mjs'
import { createMirrorIndex } from './mirror-index.mjs'
import {
  WS_ID_BASE, DECORATOR_WORK, DECORATOR_REF,
  SOURCE_SECTION, META_SECTION, CODE_SECTION,
  CHANNEL_BY_DECORATOR, CHANNEL_LABELS, CHANNEL_EMOJI,
  categoryOfItem, decoratorNum, workstoreWire,
} from './wire.mjs'
import { LOCAL_SUITE } from './workstore-repository.mjs'

// wire 契约工具按原出口 re-export（测试/消费方仍从本模块 import）。
export { categoryOfItem } from './wire.mjs'

/**
 * 把本地作品合并进列表响应，并按频道分组：
 * 分区列表只前置「属于该频道」的本地作品；收藏/搜索/总表前置全部。仅第一页前置，深翻页不重复。
 */
export function mergeLocalItems(pathname, body, search, locals) {
  if (!body || !Array.isArray(body.items)) return body
  const m = /^\/api\/(my\/favorites|community\/category\/([a-z_]+)|worklist|search)/.exec(pathname || '')
  if (!m) return body
  const offset = Number((/[?&]offset=(\d+)/.exec(search || '') || [])[1] || 0)
  if (offset > 0) return body
  const channel = m[2] || null
  const picked = (locals || []).filter((it) => !channel || categoryOfItem(it) === channel)
  if (!picked.length) return body
  // 预装作品与镜像里同一 ddr0 作品去重：本地（数据库）版本优先，剔除镜像重复项。
  const localDdr0 = new Set(picked.map((it) => it && it.ddr0_id).filter((v) => v != null))
  const remoteRaw = localDdr0.size ? (body.items || []).filter((it) => !localDdr0.has(it && it.id)) : (body.items || [])
  const removed = (body.items || []).length - remoteRaw.length
  return { ...body, items: [...picked.map(truncDesc), ...remoteRaw.map(truncDesc)], total: (Number(body.total) || 0) + picked.length - removed }
}

/** 列表只带截断描述（参考服务端 description_truncated），详情端点才给全文。 */
function truncDesc(it) {
  const d = (it && it.description) || ''
  if (d.length <= 140) return it
  return { ...it, description: d.slice(0, 140), description_truncated: true, description_next_offset: 140 }
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

export function createWorkStoreSource({ dir, mirrorDir, log, env, index, store: injectedStore, standalone = false } = {}) {
  const idmapFile = path.join(dir || '.', 'ws-idmap.json')
  try { fs.mkdirSync(path.dirname(idmapFile), { recursive: true }) } catch { /* ignore */ }

  // mirror 清单索引：宿主半注入共享实例时整份 manifest 只解析一次；未注入则自建。
  const mirrorIndex = index || (mirrorDir ? createMirrorIndex(mirrorDir, { log }) : null)

  /* ---- work-store 句柄（STANDARD V2-1 单实例约定） ----
     注入式（宿主提供 workStore 服务）：用共享服务，不自开句柄、不负责 close。
     宿主内服务缺席（standalone=false，缺省）：降级为空，绝不私开第二个 work-store 实例。
     独立式（显式 standalone=true，离线单装/测试）：懒开只读单实例，失败降级为空，绝不让宿主崩。 */
  let ownStore = null
  let storeFailed = false
  let degradeWarned = false
  function getStore() {
    if (injectedStore) return injectedStore
    // 宿主内一律消费注入的共享服务；服务缺席时降级为空，不私开第二实例（V2-1）。
    if (!standalone) {
      if (!degradeWarned) {
        degradeWarned = true
        log?.warn?.('[workstore] workStore 共享服务不在场且未声明 standalone，画廊桥降级为空（不自开第二实例，V2-1）；仅显示镜像/本地 JSON 作品。')
      }
      return null
    }
    if (ownStore) return ownStore
    if (storeFailed) return null
    try {
      ownStore = createWorkStore({ env })
      return ownStore
    } catch (err) {
      storeFailed = true
      log?.warn?.(`[workstore] 打不开本地作品库，画廊仅显示镜像/本地 JSON 作品：${err?.message || err}`)
      return null
    }
  }

  /* ---- 数字 id ↔ work-store id 双向映射（持久化，稳定跨重启） ----
     注入式落点 work_meta 'ddr0.wsIdmap'（与迁移一致）；缺省回退旧 ws-idmap.json 再 fresh，
     首次 flush 即把旧文件映射搬进 work_meta，id 不重排。独立式仍走文件。 */
  function loadIdmap() {
    if (injectedStore) {
      const m = injectedStore.getMeta('ddr0.wsIdmap', null)
      if (m && typeof m === 'object') return m
    }
    return readJsonSafe(idmapFile) || { next: WS_ID_BASE, byWork: {} }
  }
  let idmap = loadIdmap()
  if (!idmap.byWork) idmap.byWork = {}
  if (!Number.isFinite(idmap.next)) idmap.next = WS_ID_BASE
  let byNumeric = new Map()
  for (const [workId, n] of Object.entries(idmap.byWork)) byNumeric.set(Number(n), workId)
  let idmapDirty = false
  function flushIdmap() {
    if (!idmapDirty) return
    try {
      if (injectedStore) injectedStore.setMeta('ddr0.wsIdmap', idmap)
      else writeJsonAtomic(idmapFile, idmap)
      idmapDirty = false
    } catch { /* 读多写少，失败下次再试 */ }
  }
  function ensureId(workId) {
    let n = idmap.byWork[workId]
    if (!Number.isFinite(n)) {
      n = idmap.next++
      idmap.byWork[workId] = n
      byNumeric.set(n, workId)
      idmapDirty = true
    }
    return n
  }
  function workIdOf(numericId) {
    return byNumeric.get(Number(numericId)) || null
  }

  /* ---- mirror 代码读取：共享索引 O(1) 查 bundles，本地按作品号缓存（含 null） ----
     缓存键带 manifest mtime：主站同步改写 manifest 后索引重建，旧缓存自动失效，
     无需手动清（invalidateCodeCache 仍保留供显式调用）。 */
  const mirrorCodeCache = new Map()
  function mirrorMtime() {
    try { return mirrorIndex?.load?.()?.mtime ?? 0 } catch { return 0 }
  }
  function readMirrorCode(workNum, exts) {
    const key = `${mirrorMtime()}:${workNum}:${exts.join('|')}`
    if (mirrorCodeCache.has(key)) return mirrorCodeCache.get(key)
    let buf = null
    try {
      if (mirrorIndex) buf = mirrorIndex.codeFor(workNum, exts)
    } catch (err) {
      log?.warn?.(`[workstore] 读 mirror 代码 ${workNum} 失败：${err?.message || err}`)
    }
    if (mirrorCodeCache.size > 256) mirrorCodeCache.clear()
    mirrorCodeCache.set(key, buf)
    return buf
  }
  /** 显式清代码缓存（主站同步后调用；mtime 键已自动失效，此为兜底）。 */
  function invalidateCodeCache() {
    mirrorCodeCache.clear()
  }
  /** 作品挂的装饰器作品号：预装看 meta.ddr0.decorator，PPT 生成物默认 PPTist 3686。 */
  function decoratorWorkNum(numericId) {
    const workId = workIdOf(numericId)
    const s = getStore()
    let dec = ''
    if (workId && s) {
      try { const w = s.getWork(workId); dec = (w && w.meta && w.meta.ddr0 && w.meta.ddr0.decorator) || '' } catch { /* ignore */ }
    }
    if (!dec) dec = DECORATOR_REF
    return decoratorNum(dec) || DECORATOR_WORK
  }
  function getDecoratorCode(numericId) {
    const n = numericId == null ? DECORATOR_WORK : decoratorWorkNum(numericId)
    return readMirrorCode(n, ['js', 'decorator.js'])
  }

  /* ---- 标题解析：work.title 常为空（迁移只存了会话级标题），优先取 deck 内真实标题 ----
     解析结果持久化进 ws-idmap.json 的 titles 段：冷启动不再为每个作品读整份 deck
     （列表只要元数据，参考服务端「列表不取正文」），updatedAt 变了才重读一次。 */
  const titleCache = new Map()
  if (!idmap.titles) idmap.titles = {}
  function resolveTitle(work) {
    const t = work.title || ''
    if (t && !/^session-/.test(t) && t !== work.sessionId) return t
    const hit = titleCache.get(work.id) || idmap.titles[work.id]
    if (hit && hit.updatedAt === work.updatedAt) return hit.title || work.brief || '未命名演示文稿'
    let deckTitle = ''
    const s = getStore()
    if (s) { try { const d = s.getDocument(work.id, 'deck'); deckTitle = (d && d.title) || '' } catch { /* ignore */ } }
    const rec = { updatedAt: work.updatedAt, title: deckTitle }
    titleCache.set(work.id, rec)
    idmap.titles[work.id] = rec
    idmapDirty = true
    return deckTitle || work.brief || '未命名演示文稿'
  }

  /* ---- work-store 作品 → ddr0 item（字段映射在 lib/wire.mjs，这里只解析桥接状态） ---- */
  function toItem(work, numericId, opts = {}) {
    const id = numericId ?? ensureId(work.id)
    return workstoreWire({ work, id, title: resolveTitle(work), truncateDesc: opts.truncateDesc })
  }

  // 分页取全量：listWorks 单页上限 500，过去硬截断 500 会静默丢作品。
  // 逐页 offset 推进直到取满 total 或末页不足 500；上限 200 页（10 万件）防失控。
  function listItems() {
    const s = getStore()
    if (!s) return []
    const works = []
    try {
      const PAGE = 500
      for (let page = 0; page < 200; page += 1) {
        const res = s.listWorks({ limit: PAGE, offset: page * PAGE })
        const batch = (res && res.items) || []
        works.push(...batch)
        const total = Number(res && res.total)
        if (batch.length < PAGE || (Number.isFinite(total) && works.length >= total)) break
      }
    } catch { return [] }
    // 本地库作品（suite=ddr0-local）由 repository 供给，桥接这里剔除以免重复计数。
    const galleryWorks = works.filter((w) => w.suite !== LOCAL_SUITE)
    const items = galleryWorks.map((w) => toItem(w, undefined, { truncateDesc: true }))
    flushIdmap()
    return items
  }

  function getItem(numericId) {
    const workId = workIdOf(numericId)
    if (!workId) return null
    const s = getStore()
    if (!s) return null
    let work = null
    try { work = s.getWork(workId) } catch { return null }
    return work ? toItem(work, Number(numericId)) : null
  }

  function has(numericId) {
    return !!workIdOf(numericId)
  }

  function getDeck(numericId) {
    const workId = workIdOf(numericId)
    if (!workId) return null
    const s = getStore()
    if (!s) return null
    try { return s.getDocument(workId, 'deck') } catch { return null }
  }

  /** SPA WorkView 的 viewDoc：view.source 分节原文（幻灯片 JSON / 预装 view_source）。 */
  function getViewSource(numericId) {
    const deck = getDeck(numericId)
    if (deck) return JSON.stringify(deck)
    const workId = workIdOf(numericId)
    const s = getStore()
    if (workId && s) {
      try { const doc = s.getDocument(workId); if (doc && typeof doc.view_source === 'string') return doc.view_source } catch { /* ignore */ }
    }
    return ''
  }

  /** .works 单文件包：META（含 session_id，便于后续拓展）＋ WORKFLOW-SOURCE（数据）＋ CODE（代码，若有）。 */
  function getBundle(numericId) {
    const workId = workIdOf(numericId)
    if (!workId) return null
    const s = getStore()
    if (!s) return null
    let work = null
    try { work = s.getWork(workId) } catch { return null }
    if (!work) return null
    const doc = (() => { try { return s.getDocument(workId) } catch { return null } })()
    const deck = doc && doc.deck ? doc.deck : null
    const ddr0 = (work.meta && work.meta.ddr0) || null
    const decorator = ddr0 ? (ddr0.decorator || '') : DECORATOR_REF
    const decNum = decoratorNum(decorator)
    const category = (ddr0 && ddr0.category) || CHANNEL_BY_DECORATOR[decNum] || 'ppt'
    const tagsArr = (ddr0 && Array.isArray(ddr0.tags) && ddr0.tags.length) ? ddr0.tags
      : (Array.isArray(work.tags) && work.tags.length ? work.tags : [CHANNEL_LABELS[category] || 'PPT', '本地'])
    const meta = {
      name: resolveTitle(work),
      brief: work.brief || '',
      tags: tagsArr,
      emoji: (ddr0 && ddr0.emoji) || CHANNEL_EMOJI[category] || '📑',
      category,
      view: decorator ? { kind: 'code', decorator, source: SOURCE_SECTION } : { kind: 'code' },
      session_id: work.sessionId || '',
      work_id: work.id,
      suite: work.suite || 'ppt',
      kind: work.kind || 'deck',
      ...(ddr0 ? { ddr0_id: ddr0.id, preinstalled: true } : {}),
    }
    const parts = [META_SECTION, JSON.stringify(meta, null, 2)]
    if (deck) parts.push(SOURCE_SECTION, JSON.stringify(deck))
    else if (doc && typeof doc.view_source === 'string' && doc.view_source) parts.push(SOURCE_SECTION, doc.view_source)
    if (doc && typeof doc.code === 'string' && doc.code) parts.push(CODE_SECTION, doc.code)
    return parts.join('\n') + '\n'
  }

  /** 作品主体代码：优先库里存的 code（预装自包含），其次 mirror 同 id 代码包，最后占位。 */
  function getCode(numericId) {
    const workId = workIdOf(numericId)
    const s = getStore()
    if (workId && s) {
      try {
        const doc = s.getDocument(workId)
        if (doc && typeof doc.code === 'string' && doc.code) return Buffer.from(doc.code, 'utf8')
        const w = s.getWork(workId)
        const ddr0 = w && w.meta && w.meta.ddr0
        if (ddr0 && ddr0.id) {
          const b = readMirrorCode(ddr0.id, ['js'])
          if (b) return b
        }
      } catch { /* ignore */ }
    }
    return Buffer.from(getPlaceholderCode(numericId), 'utf8')
  }

  /** 作品主体占位代码（work-v1 契约）。有装饰器时 SPA 走 decorator.js，此包仅兜底。 */
  function getPlaceholderCode(numericId) {
    const item = getItem(numericId)
    const name = item ? item.name : '本地作品'
    const safe = String(name).replace(/[<>&]/g, '')
    return `(function () {
  var DOC = ${JSON.stringify(`「${safe}」的看点在顶图：点顶图开 PPT 幻灯片只读放映（数据来自本地 work-store）。`)};
  function mount(view) {
    var stage = view && view.stage;
    if (stage) stage.innerHTML = '<div style="padding:32px;font:14px/1.7 system-ui;color:#555">' + DOC + '</div>';
  }
  if (typeof window !== 'undefined' && window.Work && typeof window.Work.register === "function") {
    window.Work.register({ mount: mount });
  }
})();
`
  }

  function close() {
    // 注入式共享服务由宿主驱动负责关闭（V2-1）；独立式才关自己的句柄。
    if (injectedStore) return
    try { ownStore?.close() } catch { /* ignore */ }
    ownStore = null
  }

  return {
    listItems, getItem, has, getViewSource, getBundle, getPlaceholderCode, getCode, getDecoratorCode, invalidateCodeCache, close,
    get enabled() { return !!getStore() },
  }
}
