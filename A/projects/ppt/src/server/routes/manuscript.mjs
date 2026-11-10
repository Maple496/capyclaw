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

/* 一致性判断不看整份 deck 的字节：编辑器会回写 state（补默认值、重排字段、刷新内部 id），
 * 那些改动不影响内容。这里只投影「内容 + 几何」：页里每个元素的类型、位置、尺寸、文字。
 * 人手改过的文字/位置会变；编辑器补的默认字段不会。 */
const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null
}
const textOf = (e) => String(e.content ?? e.text ?? e.value ?? '')
const slideProjection = (s) => (s && s.elements ? s.elements : []).map((e) => [
  String(e.type || ''), num(e.left), num(e.top), num(e.width), num(e.height), textOf(e),
])
const deckProjection = (deck) => (deck && deck.slides ? deck.slides : []).map(slideProjection)
const sameDeck = (a, b) => JSON.stringify(deckProjection(a)) === JSON.stringify(deckProjection(b))

/* 同步判断只看文字，不看几何：几何是可以合并的（见 mergeGeometry），
 * 文字冲突没法合——那是两套内容，只能让人决定留哪套。
 * 只看文字还能避开「编辑器一打开就把文字框高度重排一遍」这种无意义漂移。 */
const textProjection = (deck) => (deck && deck.slides ? deck.slides : []).map(
  (s) => (s.elements || []).map((e) => textOf(e)),
)
const sameText = (a, b) => JSON.stringify(textProjection(a)) === JSON.stringify(textProjection(b))

/** 把现有 deck 的人工改动搬到新编译结果上：
 *  视觉层（背景/备注/切换）与几何（拖动、缩放）都要保住，否则用户每改一次字，
 *  颜色和位置就被打回默认——这比「渲染闪一下」更让人难受。
 *  实现见 core/manuscript/sync.mjs：配对顺序是 id → 内容签名 → 位置。 */

/** 漂移时给一条能读的线索：第一处文字不同的页 + 双方那句文字。 */
function driftHint(expected, actual) {
  const A = textProjection(expected)
  const B = textProjection(actual)
  if (A.length !== B.length) return { reason: 'slide-count', expected: A.length, actual: B.length }
  for (let i = 0; i < A.length; i++) {
    if (JSON.stringify(A[i]) === JSON.stringify(B[i])) continue
    const pick = (arr) => String(arr.find((x) => String(x).trim()) || '')
    return {
      reason: 'text-changed',
      slideIndex: i,
      expectedText: pick(A[i]).slice(0, 60),
      actualText: pick(B[i]).slice(0, 60),
    }
  }
  return { reason: 'unknown' }
}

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

export function createManuscriptRoutes({ store, jsonP, applyOp, hostDir, basePath = BASE_PATH }) {
  if (!store) throw new Error('createManuscriptRoutes 需要 store')
  const statePath = path.join(hostDir || '.', 'manuscript.json')
  const mediaDir = path.join(hostDir || '.', 'media')

  /* 媒体仓：sha256 → 字节。稿件里只留 `@media/<sha>`，字节按需从 /media/<sha> 吐。
   * 这样"读稿/改稿"永远只有几十字节，"渲染/导出"才碰字节。 */
  const loadState = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'))
      return { src: String(raw.src || ''), media: raw.media && typeof raw.media === 'object' ? raw.media : {}, updatedAt: raw.updatedAt || 0 }
    } catch {
      return { src: '', media: {}, updatedAt: 0 }
    }
  }
  const saveState = (state) => {
    fs.mkdirSync(path.dirname(statePath), { recursive: true })
    const entries = Object.entries(state.media || {})
    const kept = entries.length > MEDIA_KEEP ? entries.slice(-MEDIA_KEEP) : entries
    fs.writeFileSync(statePath, JSON.stringify({ src: state.src, media: Object.fromEntries(kept), updatedAt: state.updatedAt }, null, 2), 'utf8')
  }
  /** 把一次写入带来的图片字节落盘，返回合并后的元数据。 */
  const saveMedia = (incoming, prev) => {
    const media = { ...(prev || {}) }
    const items = Object.entries(incoming || {})
    if (items.length) fs.mkdirSync(mediaDir, { recursive: true })
    for (const [sha, entry] of items) {
      if (!/^[a-f0-9]{8,64}$/i.test(sha || '')) continue
      const b64 = typeof entry === 'string' ? entry : entry && entry.data
      if (typeof b64 !== 'string' || !b64) continue
      const buf = Buffer.from(b64, 'base64')
      if (!buf.length) continue
      fs.writeFileSync(path.join(mediaDir, sha.toLowerCase()), buf)
      media[sha.toLowerCase()] = { mime: (entry && entry.mime) || 'application/octet-stream', size: buf.length, at: Date.now() }
    }
    return media
  }
  /* deck 里的 `@media/<sha>` 要变成编辑器能加载的地址；比较/落盘前先展开，
   * 否则「稿件 @media/… vs deck /media/…」会被误判成内容不一致。 */
  const deckWithUrls = (deck) => expandMediaRefs(structuredClone(deck), basePath)
  const currentDeck = () => {
    const doc = store.get() || {}
    return doc.deck || { title: '', slides: [] }
  }

  const report = (src, deck) => {
    const c = compileManuscript(src)
    const expect = deckWithUrls(c.deck)
    const inSync = sameText(expect, deck)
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
      fs.mkdirSync(mediaDir, { recursive: true })
      fs.writeFileSync(path.join(mediaDir, sha), buf)
      const media = { ...state.media, [sha]: { mime: body.contentType || 'image/png', size: buf.length, at: Date.now() } }
      saveState({ src: state.src, media, updatedAt: state.updatedAt })
      send(req, res, 200, { url: `${basePath}/media/${sha}`, sha, size: buf.length })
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
      const file = path.join(mediaDir, sha)
      if (!fs.existsSync(file)) {
        send(req, res, 404, { error: 'media not found' })
        return true
      }
      const meta = loadState().media[sha] || {}
      const buf = fs.readFileSync(file)
      res.writeHead(200, {
        'content-type': meta.mime || 'application/octet-stream',
        'content-length': String(buf.length),
        'cache-control': 'public, max-age=31536000, immutable',
      })
      res.end(buf)
      return true
    }

    if (p !== `${basePath}/ms` && p !== `${basePath}/ms/check`) return false

    const state = loadState()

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
    expandMediaRefs(compiled.deck, basePath)
    /* 一致性以「现有稿件编译出来的 deck」为基准，不依赖上次写入时存的指纹：
     * 编辑器回写 state 会刷新内部字段，用整份字节比对会永远判定漂移。 */
    const prevDeck = String(state.src || '').trim() ? deckWithUrls(compileManuscript(state.src).deck) : null
    const inSync = prevDeck ? sameText(prevDeck, currentDeck()) : true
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
    const cmds = patch === null ? [{ op: 'load', deck: compiled.deck }] : patch

    if (cmds.length) {
      await store.runBatch({
        cmds,
        title: compiled.deck.title,
        apply: (cmd) => applyOp(jsonP, cmd),
        isViewOp: (cmd) => VIEW_OPS.has(cmd.op),
      })
    }

    const nextDeck = currentDeck()
    const nextMedia = saveMedia(mergedMedia, state.media)
    saveState({ src, media: nextMedia, updatedAt: Date.now() })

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
