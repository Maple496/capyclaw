/**
 * 稿件端点：稿件是唯一真源，deck 是它的编译产物。
 *
 * 这条端点存在的理由：稿件必须和 deck 挂在**同一个工作台实例**上，
 * 否则「改一个字 → 整份 deck 重排」就会变成两个进程各存一份、互相打架。
 *
 *   GET  <base>/ms          读稿件 + 编译结果（含问题清单、是否与 deck 一致）
 *   POST <base>/ms          写稿件：{ src } 整稿替换 / { ops } 块级修改
 *
 * 三条不肯让步的约束：
 *  1. 编译出错（结构/容量）**不写**，把 findings 原样返回，让人一次改完；
 *  2. deck 被别的路径改过（元素级工具、人在编辑器里手改）时**不覆盖**，
 *     先报「稿件与 deck 已不一致」，要覆盖必须显式 force；
 *  3. 每次写都把「稿件 + 产物指纹」一起落盘，重启后能判断是否漂移。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { compileManuscript } from '../../core/manuscript/compile.mjs'
import { applyBlockOps } from '../../core/manuscript/edit.mjs'
import { deckDiffOps } from '../../core/manuscript/sync.mjs'
/* 同步判断是纯函数、可单测（曾经写在路由里，两个 bug 都测不到）。 */
import { driftHint, sameStyle } from '../../core/manuscript/compare.mjs'
import { expandMediaRefs, landImagesInOps, landImagesInSource } from '../tools/domains/manuscript-media.mjs'
import { auditDeck } from '../../core/audit.js'
import { BASE_PATH, VIEW_OPS } from '../constants.mjs'
import { readBody, send } from '../infra/http.mjs'

const MAX_SRC = 256 * 1024
/* 媒体仓只留最近 N 个文件的元数据（字节按 sha 存，内容寻址，重建不冲突）。 */
const MEDIA_KEEP = 400
/* 图片字节不再进稿件文本，但它们会跟着一次写入进来（base64）：
 * 上限放到 16MB，够 6MB 的图 + 稿件本身。 */
const MAX_BODY = 16 * 1024 * 1024

/** 把现有 deck 的人工改动搬到新编译结果上：
 *  视觉层（背景/备注/切换）与几何（拖动、缩放）都要保住，否则用户每改一次字，
 *  颜色和位置就被打回默认——这比「渲染闪一下」更让人难受。
 *  实现见 core/manuscript/sync.mjs：配对顺序是 id → 内容签名 → 位置。 */

const auditSummary = (deck) => {
  try {
    const a = auditDeck(deck)
    return { pass: !!a.pass, score: a.score, issues: (a.issues || []).length, summary: a.summary || {} }
  } catch (e) {
    return { pass: false, score: 0, issues: 1, error: String(e && e.message || e) }
  }
}

/** 给读端用的块表：只给「改这块要多少字 + 现在占多少」，不给行号。 */
function blockView(pages = []) {
  return pages.map((p) => ({
    id: p.id,
    layout: p.layout,
    layoutFrom: p.layoutFrom,
    title: p.title,
    chars: { title: (p.title || '').length },
  }))
}

export function createManuscriptRoutes({ store, stores = null, jsonP, applyOp, hostDir, assetStore = null, basePath = BASE_PATH, publicBase = null }) {
  /* 匹配用 basePath（宿主会把挂载前缀剥掉），生成给浏览器的 URL 用 publicBase
   * （embedded 形态带 /capyclaw/<ns>，否则编辑器/预览会去请求根路径 404）。 */
  const urlBase = publicBase || basePath
  if (!store) throw new Error('createManuscriptRoutes 需要 store')
  /* 稿件也是**每个会话一份**：以前写在 <hostDir>/manuscript.json 这一个全局文件里，
   * 新会话打开时会读到别的会话的稿子，`ppt_outline` 报 drift 之后模型就把别人的稿子
   * 整篇写进自己的 deck（2026-11-13 实测的「内容被搬过来」）。现在跟着 deck 一起落在
   * <sessionsHome>/<会话id>/manuscript.json，媒体仓仍然全局（按 sha 寻址，不串内容）。 */
  const legacyPath = path.join(hostDir || '.', 'manuscript.json')
  const mediaDir = path.join(hostDir || '.', 'media')
  /* 媒体字节统一进对象资产仓（assetStore，物理目录 assets/，与 /assets 路由同一仓）。
   * 没有 assetStore（独立运行/旧形态）才退回 hostDir/media 文件仓。deck 里的规范地址
   * 仍是 /media/<sha>——由下方 GET 别名路由从统一仓直出，旧地址永远可用。 */
  const putBytes = (buf, mime) => {
    if (assetStore) { assetStore.put(buf, mime); return }
    fs.mkdirSync(mediaDir, { recursive: true })
    fs.writeFileSync(path.join(mediaDir, createHash('sha256').update(buf).digest('hex')), buf)
  }
  const getBytes = (sha) => {
    if (assetStore) {
      const asset = assetStore.get(sha)
      if (asset) return { data: asset.data, mime: asset.contentType }
    }
    const file = path.join(mediaDir, sha)
    if (fs.existsSync(file)) return { data: fs.readFileSync(file), mime: null }
    return null
  }
  const seeded = new Set()
  const statePath = () => {
    if (!stores) return legacyPath
    const key = stores.currentKey()
    const file = path.join(stores.sessionDir(key), 'manuscript.json')
    if (!seeded.has(key)) {
      seeded.add(key)
      /* 迁移：拆库前那份全局稿子只交给 deck 一起接手它的那个会话，别让每个新会话都抄一遍。 */
      try {
        if (!fs.existsSync(file) && stores.legacySeedOwner() === key && fs.existsSync(legacyPath)) {
          fs.mkdirSync(path.dirname(file), { recursive: true })
          fs.copyFileSync(legacyPath, file)
        }
      } catch { /* 迁移失败就当这个会话还没稿子 */ }
    }
    return file
  }

  /* 媒体仓：sha256 → 字节。稿件里只留 `@media/<sha>`，字节按需从 /media/<sha> 吐。
   * 这样"读稿/改稿"永远只有几十字节，"渲染/导出"才碰字节。 */
  const loadState = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(statePath(), 'utf8'))
      return { src: String(raw.src || ''), media: raw.media && typeof raw.media === 'object' ? raw.media : {}, updatedAt: raw.updatedAt || 0 }
    } catch {
      return { src: '', media: {}, updatedAt: 0 }
    }
  }
  const saveState = (state) => {
    const file = statePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const entries = Object.entries(state.media || {})
    const kept = entries.length > MEDIA_KEEP ? entries.slice(-MEDIA_KEEP) : entries
    fs.writeFileSync(file, JSON.stringify({ src: state.src, media: Object.fromEntries(kept), updatedAt: state.updatedAt }, null, 2), 'utf8')
  }
  /** 把一次写入带来的图片字节落盘，返回合并后的元数据。 */
  const saveMedia = (incoming, prev) => {
    const media = { ...(prev || {}) }
    const items = Object.entries(incoming || {})
    for (const [sha, entry] of items) {
      if (!/^[a-f0-9]{8,64}$/i.test(sha || '')) continue
      const b64 = typeof entry === 'string' ? entry : entry && entry.data
      if (typeof b64 !== 'string' || !b64) continue
      const buf = Buffer.from(b64, 'base64')
      if (!buf.length) continue
      const mime = (entry && entry.mime) || 'application/octet-stream'
      putBytes(buf, mime)
      media[sha.toLowerCase()] = { mime, size: buf.length, at: Date.now() }
    }
    return media
  }
  const currentDeck = () => {
    const doc = store.get() || {}
    return doc.deck || { title: '', slides: [] }
  }

  /* ── 编译 memo（性能）──────────────────────────────────────────────────
   * deck 是稿件的纯函数：同一段 src 在同一 urlBase 下「编译 + 展开媒体地址」
   * 的结果恒定。读端（GET /ms 的 report）与写端（POST 的一致性基准 prevDeck）
   * 原本每次都对当前稿件整份重编译 + 深克隆展开——实测这是写路径里仅次于
   * store 落盘的大头（25 页约 0.6ms 编译 + 0.35ms 克隆）。这里按会话缓存
   * 「最近一份 src 的编译结果 + 已展开 deck」，命中即复用，省掉重复编译/克隆。
   *
   * 两条安全前提（缺一就会把缓存变成第二份真源、让 drift 检测失真）：
   *  1. 缓存里的 deck 必须私有：POST 把 cmds 携带的 slide/deck 深克隆后才交给
   *     store（见 isolateCmds），store 侧元素级 op 的就地改动碰不到缓存对象；
   *  2. expect 只用于 sameStyle/driftHint 的只读比较，绝不回写、绝不交 store。
   * key 用会话（stores.currentKey()）；同一会话任意时刻只有一份「当前稿件」，
   * 单条目即可。src 字符串失配就重编译，天然随每次写入失效。 */
  const compileMemo = new Map()
  const MEMO_MAX = 128
  const memoKey = () => (stores ? stores.currentKey() : '__legacy__')
  const compiledFor = (src) => {
    const key = memoKey()
    const hit = compileMemo.get(key)
    if (hit && hit.src === src) {
      compileMemo.delete(key); compileMemo.set(key, hit) /* LRU 刷新到最新 */
      return hit
    }
    const c = compileManuscript(src)
    /* 新编译结果是私有对象（buildDeck 全新构造），就地展开安全；
     * 空稿 deck=EMPTY_DECK（slides 为空）展开是无操作，同样安全。 */
    expandMediaRefs(c.deck, urlBase)
    const entry = { src, c, expect: c.deck }
    compileMemo.set(key, entry)
    if (compileMemo.size > MEMO_MAX) compileMemo.delete(compileMemo.keys().next().value)
    return entry
  }
  /* 把要交给 store 的 cmds 深克隆，切断与编译结果（要进缓存）的对象共享。
   * 只克隆真正携带 deck/slide 的命令：块级编辑通常只动 1 页（~0.01ms），
   * 整份 load（换预设/大重写）才克隆整份 deck。其余命令原样透传。 */
  const isolateCmds = (cmds) => cmds.map((cmd) => {
    if (cmd && cmd.slide) return { ...cmd, slide: structuredClone(cmd.slide) }
    if (cmd && cmd.deck) return { ...cmd, deck: structuredClone(cmd.deck) }
    return cmd
  })

  const report = (src, deck) => {
    const { c, expect } = compiledFor(src)
    const inSync = sameStyle(expect, deck)
    return {
      ok: c.ok,
      inSync,
      ...(inSync ? {} : { drift: driftHint(expect, deck) }),
      src,
      doc: { title: c.deck.title, preset: c.meta.preset || 'clean' },
      blocks: blockView(c.pages),
      blockIds: c.blockIds,
      findings: c.findings,
      stats: { ...c.stats, chars: src.length },
      pages: c.deck.slides.length,
    }
  }

  return async function manuscriptRoutes(req, res, u) {
    const p = u.pathname
    /* 稿件状态要在媒体上传之前读到：上传要用它合并 media 元数据。
     * 曾经这一行写在媒体块之后 → POST /media 抛 TDZ（Cannot access 'state' before
     * initialization）→ 500 → 客户端（putAsset）逐个试兜底地址，最后报一个无关的
     * 405，于是「插入图片」就永远失败。 */
    const state = loadState()

    /* 上传：`{ data: base64, contentType }` → 内容寻址存进媒体仓，返回可直出的地址。
     * ppt_image 与稿件里的图片都走这一个口，不再有「资产服务」第二条路。 */
    if (req.method === 'POST' && p === `${basePath}/media`) {
      let body
      try { body = await readBody(req, MAX_BODY) } catch (e) {
        send(req, res, 400, { error: String(e && e.message || e) })
        return true
      }
      const b64 = typeof body?.data === 'string' ? body.data : ''
      if (!b64) {
        send(req, res, 400, { error: '缺少 data（base64）' })
        return true
      }
      const buf = Buffer.from(b64, 'base64')
      if (!buf.length) {
        send(req, res, 400, { error: '图片为空' })
        return true
      }
      if (buf.length > 6 * 1024 * 1024) {
        send(req, res, 413, { error: `图片太大（${Math.round(buf.length / 1024)}KB，上限 6MB）` })
        return true
      }
      const sha = createHash('sha256').update(buf).digest('hex')
      putBytes(buf, body.contentType || 'image/png')
      const media = { ...state.media, [sha]: { mime: body.contentType || 'image/png', size: buf.length, at: Date.now() } }
      saveState({ src: state.src, media, updatedAt: state.updatedAt })
      send(req, res, 200, { url: `${urlBase}/media/${sha}`, sha, size: buf.length })
      return true
    }

    /* 媒体按 sha 直出，带 immutable 缓存：同一张图只下载一次，且永远不会过期。 */
    const mediaPrefix = `${basePath}/media/`
    if (req.method === 'GET' && p.startsWith(mediaPrefix)) {
      const sha = p.slice(mediaPrefix.length).toLowerCase()
      if (!/^[a-f0-9]{8,64}$/.test(sha)) {
        send(req, res, 400, { error: 'bad media id' })
        return true
      }
      const found = getBytes(sha)
      if (!found) {
        send(req, res, 404, { error: 'media not found' })
        return true
      }
      const meta = loadState().media[sha] || {}
      const buf = found.data
      res.writeHead(200, {
        'content-type': found.mime || meta.mime || 'application/octet-stream',
        'content-length': String(buf.length),
        'cache-control': 'public, max-age=31536000, immutable',
      })
      res.end(buf)
      return true
    }

    if (p !== `${basePath}/ms` && p !== `${basePath}/ms/check`) return false

    if (req.method === 'GET' && p === `${basePath}/ms`) {
      const r = report(state.src, currentDeck())
      /* 空工作台不是错误：没人写过稿而已。只有真编译不过才算 ok:false。 */
      r.findings = r.findings.filter((f) => f.kind !== 'empty')
      r.ok = true
      r.empty = !String(state.src || '').trim()
      send(req, res, 200, r)
      return true
    }

    if (req.method !== 'POST') {
      send(req, res, 405, { error: 'method not allowed' })
      return true
    }

    let body
    try { body = await readBody(req, MAX_BODY) } catch (e) {
      send(req, res, 400, { error: String(e && e.message || e) })
      return true
    }

    const dryRun = !!body.dryRun
    const force = !!body.force
    const hasOps = Array.isArray(body.ops) && body.ops.length > 0
    let src = body.src != null ? String(body.src) : state.src
    if (src.length > MAX_SRC) {
      send(req, res, 413, { error: `稿件太大（${Math.round(src.length / 1024)}KB，上限 ${MAX_SRC / 1024}KB）。图片请用引用，不要把字节写进文本。` })
      return true
    }
    const editFindings = []
    let appliedCount = 0

    /* 图片只做引用：不管是 MCP 写进来、面板粘贴进来还是块级 op 带进来的，
     * 都在这一层落地成 `@media/<sha>` + 字节进媒体仓。放在路由而不是能力层，
     * 是因为面板也走这个端点——不能有第二条「谁顺手谁落地」的路。 */
    const landedOps = hasOps ? await landImagesInOps(body.ops, null, editFindings) : null
    const ops = landedOps ? landedOps.ops : body.ops
    const landedSrc = await landImagesInSource(src, null, editFindings)
    src = landedSrc.text
    const mergedMedia = {
      ...(body.media && typeof body.media === 'object' ? body.media : {}),
      ...(landedOps ? landedOps.media : {}),
      ...landedSrc.media,
    }
    if (src.length > MAX_SRC) {
      send(req, res, 413, { error: `稿件太大（${Math.round(src.length / 1024)}KB，上限 ${MAX_SRC / 1024}KB）。图片请用引用，不要把字节写进文本。` })
      return true
    }

    if (hasOps) {
      const edited = applyBlockOps(src, ops)
      editFindings.push(...edited.findings)
      if (!edited.findings.length) src = edited.src
      appliedCount = edited.applied.length
      if (!edited.findings.length && appliedCount === 0) {
        editFindings.push({ level: 'warn', kind: 'edit-no-op', where: 'doc', message: '没有要执行的编辑操作' })
      }
    }

    const compiled = compileManuscript(src)
    /* 放进 state 的 deck 里不能留 `@media/…`：编辑器只会当普通字符串，图就不显示。
     * 展开成 `<base>/media/<sha>`，字节由 GET 处理按需吐。 */
    expandMediaRefs(compiled.deck, urlBase)
    /* 一致性以「现有稿件编译出来的 deck」为基准，不依赖上次写入时存的指纹：
     * 编辑器回写 state 会刷新内部字段，用整份字节比对会永远判定漂移。 */
    const prevDeck = String(state.src || '').trim() ? compiledFor(state.src).expect : null
    const inSync = prevDeck ? sameStyle(prevDeck, currentDeck()) : true
    const payload = {
      ok: compiled.ok && !editFindings.some((f) => f.level === 'error'),
      inSync,
      ...(inSync ? {} : { drift: driftHint(prevDeck, currentDeck()) }),
      src,
      doc: { title: compiled.deck.title, preset: compiled.meta.preset || 'clean' },
      blocks: blockView(compiled.pages),
      blockIds: compiled.blockIds,
      findings: [...editFindings, ...compiled.findings],
      applied: appliedCount,
      stats: { ...compiled.stats, chars: src.length },
      pages: compiled.deck.slides.length,
    }

    if (hasOps && !String(state.src || '').trim() && (currentDeck().slides || []).length > 0) {
      /* 现有 deck 不是稿件生成的（导入 / ppt_deck / 人工搭的），没有块可改。
       * 直接报 edit-error 会说「找不到块 p1」，误导；这里说清楚原因和两条出路。 */
      send(req, res, 200, {
        ...payload,
        wrote: false,
        applied: 0,
        refusal: 'no-manuscript',
        message: '当前 deck 没有对应的稿件（可能是导入或旧路径生成的），所以没有块可以按 id 修改。要么用 ppt_write 用稿件重建整份 deck（会替换现有内容），要么对这处用元素级工具改。',
      })
      return true
    }

    if (dryRun) {
      const dryRefusal = editFindings.some((f) => f.level === 'error')
        ? 'edit-error'
        : (compiled.findings.some((f) => f.level === 'error') ? 'compile-error' : '')
      send(req, res, 200, { ...payload, wrote: false, refusal: dryRefusal, audit: auditSummary(compiled.deck) })
      return true
    }

    const hard = payload.findings.filter((f) => f.level === 'error')
    if (hard.length) {
      /* 编译不过就一个字都不写：半截状态比报错更难查。
       * 用 200 + wrote:false 而不是 4xx：MCP 工具看到的应该是「结构化拒绝 + 全部问题」，
       * 不是一个被截断的 HTTP 错误字符串。
       * 拒绝原因要分清：块操作本身不成立（找不到 id）与稿件编译不过，修法完全不同。 */
      const editError = editFindings.some((f) => f.level === 'error')
      send(req, res, 200, {
        ...payload,
        wrote: false,
        applied: 0,
        refusal: editError ? 'edit-error' : 'compile-error',
        audit: auditSummary(compiled.deck),
      })
      return true
    }

    /* deck 是稿件的纯函数：稿件说白底就白底、说蓝底就蓝底。工作台画布上的手动改动
     * 不再被搬过来（那需要第二条真源，正是上一版的接缝）。这里只把「被谁改过」说清楚，
     * 不拦写入——拦一次就多一轮往返，而且拦完还是要覆盖。 */
    if (!payload.inSync) {
      payload.findings.push({
        level: 'warn',
        kind: 'deck-rebased',
        where: 'doc',
        message: '当前 deck 与稿件不一致（画布上手动改过，或用了元素级工具）；已按稿件重建，那些改动不再保留。要保住视觉，请写进稿件：background / accent / notes / 图片。',
        drift: payload.drift,
      })
    }

    /* 用稿件替换「不是稿件生成的」deck：允许，但必须留下痕迹，
     * 否则用户会以为原来的页只是被改了，而不是被整份换掉。 */
    if (!hasOps && !String(state.src || '').trim() && (currentDeck().slides || []).length > 0) {
      payload.findings.push({
        level: 'warn',
        kind: 'deck-replaced',
        where: 'doc',
        message: '当前 deck 原本不是稿件生成的，本次写入已整份替换；原有页面不可恢复。',
      })
    }

    /* 只改真正变了的页。整份 load 会让编辑器重画整份 deck——用户看到的就是
     * 「先变白、再变回蓝色、最后才删页」。算不出小补丁（换预设、整份重写、
     * 页数变动过大）时才退回一次 load。空补丁表示内容没变：不必动 deck。 */
    const before = currentDeck()
    const patch = deckDiffOps(before, compiled.deck)
    /* isolateCmds：交给 store 的 deck/slide 深克隆，编译结果保持私有（进 memo）。 */
    const cmds = isolateCmds(patch === null ? [{ op: 'load', deck: compiled.deck }] : patch)

    /* 先把图片字节落盘，再推 cmds 给编辑器。旧顺序相反：runBatch 先推了带
     * <base>/media/<sha> 的 load/add-element，编辑器 <img> 立刻 GET，而此刻
     * saveMedia 还没写字节 → 404 media not found；PPTist 对失败图片不重试 →
     * 封面空白。离线渲染/服务端导出在落盘后取图却正常，于是「预览有图、
     * 编辑器/交付无图」。字节先落盘，两条路看到的就都是同一份完整媒体仓。 */
    const nextMedia = saveMedia(mergedMedia, state.media)
    saveState({ src, media: nextMedia, updatedAt: Date.now() })

    if (cmds.length) {
      await store.runBatch({
        cmds,
        title: compiled.deck.title,
        apply: (cmd) => applyOp(jsonP, cmd),
        isViewOp: (cmd) => VIEW_OPS.has(cmd.op),
      })
    }

    /* 写成功：这份 src 就是「当前稿件」，回填 memo——下一次 GET /ms 与下一次
     * POST 的 prevDeck 直接命中，不再重编译。compiled.deck 已经 isolateCmds
     * 与 store 隔离，进缓存不会被后续元素级改动污染。拒绝/dryRun 路径在上方
     * 提前 return，不会走到这里，缓存仍与已落盘的 state.src 一致。 */
    compileMemo.set(memoKey(), { src, c: compiled, expect: compiled.deck })
    if (compileMemo.size > MEMO_MAX) compileMemo.delete(compileMemo.keys().next().value)

    const nextDeck = currentDeck()

    /* 写成功后 deck 已经等于稿件，上一刻算出来的 drift 就过期了：
     * 留着会让调用方以为还有冲突（inSync:true 与 drift 同时出现）。 */
    const { drift: _stale, ...clean } = payload
    send(req, res, 200, {
      ...clean,
      inSync: true,
      wrote: true,
      patched: patch !== null,
      ops: patch ? patch.length : 0,
      audit: auditSummary(nextDeck),
      seq: (store.get() || {}).seq | 0,
    })
    return true
  }
}
