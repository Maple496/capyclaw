/**
 * 版面体检（ppt_inspect）：把「这页排版哪里不对」变成可复现的数字。
 *
 * 存在理由：模型看一页版式只有两条路——截图（像素，但整份拼图里 320px 的缩略图
 * 什么也读不出）和读 deck（有几何，没有字号/行数/溢出）。两条都不足以判断
 * 「第三页为什么难看」，于是模型去读工作台源码、去 405 探接口，175 秒什么也没改。
 *
 * 这里补上第三条：不需要编辑器在线，用 core/measure.js 的那把尺子算出每个元素
 * 排了几行、要占多高、会不会压住下面的元素、有没有越界/重叠/字号过小。
 * 结论是确定性的——同样的 deck 永远给同样的数字，不会像截图那样「看不清」。
 */
import { htmlOf, textHolder } from './text.js'
import {
  CANVAS_H, CANVAS_W, LINE_HEIGHT, PARAGRAPH_GAP,
  elementFontSize, measureText, overflowOf,
} from './measure.js'

const KIND_LABEL = {
  text: '文本', shape: '形状', image: '图片', chart: '图表', table: '表格', latex: '公式', line: '线条',
}

/** 版式名从 slide.id 反推（编译产物用 lt_<layout>_<i> 命名）。 */
const LAYOUT_BY_ID = [
  ['lt_cover_', 'cover'], ['lt_section_', 'section'], ['lt_bullets_', 'bullets'],
  ['lt_two_', 'two'], ['lt_stat_', 'stat'], ['lt_table_', 'table'],
  ['lt_chart_page_', 'chart'], ['lt_formula_', 'formula'], ['lt_quote_', 'quote'], ['lt_end_', 'end'],
]

/* 重叠门限与审计一致（audit.js 的 overlapMin / overlapErr 默认值），
 * 同一个现象在两个工具里必须给同一个判断。 */
const OVERLAP_WARN = 0.15
const OVERLAP_ERROR = 0.3
/* 字号下限：投影时 12px 已经很难读，正文更小就没意义了。 */
const MIN_FONT = 12
/* 贴边门限：版式自己的出血装饰（整宽色条）不算，只看文字/图片。 */
const EDGE = 24

const num = (value) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export function layoutOfSlide(slide) {
  const id = String(slide && slide.id ? slide.id : '')
  for (const [prefix, layout] of LAYOUT_BY_ID) if (id.startsWith(prefix)) return layout
  return ''
}

/** HTML → 保留换行的纯文本（<p> 与 <br> 都是换行）。 */
export function plainOf(html) {
  return String(html == null ? '' : html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

/** 段落切分：每段各自折行，段间有 5px 间距。 */
export function paragraphsOf(html) {
  const lines = plainOf(html).split('\n').map((line) => line.trim())
  while (lines.length > 1 && !lines[lines.length - 1]) lines.pop()
  return lines.length ? lines : ['']
}

const excerptOf = (text, max = 30) => {
  const flat = String(text || '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

/** 单元素量尺：盒子、字号、行数、所需高度。 */
export function measureElement(element, order = 0) {
  const box = {
    left: num(element?.left),
    top: num(element?.top),
    width: num(element?.width),
    height: num(element?.height),
  }
  const type = String(element?.type || 'text')
  const holder = textHolder(element)
  const html = holder ? htmlOf(element) : ''
  const paragraphs = holder ? paragraphsOf(html) : []
  const text = paragraphs.join(' ').trim()
  const fontSize = holder ? elementFontSize(element, htmlOf) : 0
  const align = String(/text-align:\s*([a-z]+)/i.exec(html)?.[1] || 'left').toLowerCase()
  let lines = 0
  let need = 0
  let lineWidth = 0
  if (holder) {
    for (const paragraph of paragraphs) {
      const estimate = measureText(paragraph, { width: box.width, fontSize })
      lines += estimate.lines
      need += estimate.lines * fontSize * LINE_HEIGHT
      /* 实际占到多宽：折行后的行宽不会超过框宽，也不会超过内容的 em 数 */
      lineWidth = Math.max(lineWidth, Math.min(estimate.capacity, estimate.units) * fontSize)
    }
    need += Math.max(0, paragraphs.length - 1) * PARAGRAPH_GAP
    need = Math.round(need)
    lineWidth = Math.round(lineWidth)
  }
  /* 字墨矩形：文字只占「实际排到的宽 × 所需的高」，不是整个文本框。
   * 用文本框去判重叠会误报——一个 880px 宽、写着两个字的标题框，
   * 会和右侧的配图「重叠 48%」，但画面上它们离得很远。
   * 高度取 min(盒高, 所需)：文字挤出盒子的那部分由 text-overflow 报（并指出压到谁），
   * 不再重复算一次「重叠」。竖直方向 PPTist 默认顶端对齐（justifyContent: top）。 */
  let glyphLeft = box.left
  if (align === 'center') glyphLeft = box.left + (box.width - lineWidth) / 2
  else if (align === 'right') glyphLeft = box.left + box.width - lineWidth
  const glyph = holder
    ? { left: glyphLeft, top: box.top, width: lineWidth, height: Math.min(box.height, need) }
    : { ...box }
  return {
    order,
    id: String(element?.id || ''),
    type,
    kind: KIND_LABEL[type] || type,
    holder: !!holder,
    box,
    glyph,
    fontSize,
    lines,
    need,
    lineWidth,
    align,
    text,
    excerpt: excerptOf(text),
    truncated: /…$/.test(text),
  }
}

const areaOf = (box) => Math.max(0, box.width) * Math.max(0, box.height)

function overlapArea(a, b) {
  const x = Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left))
  const y = Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top))
  return x * y
}

/** 溢出时文字会往下长，第一个被压到的元素。
 *  水平方向按文本框判：同一列里上方文字长出去，是压到下面那一列的整块内容，
 *  不是只压到对方字墨的那几个字。 */
function collisionBelow(item, others) {
  const bottom = item.box.top + item.need
  const minWidth = item.box.width * 0.35
  let hit = null
  for (const other of others) {
    if (other.id === item.id) continue
    if (other.box.top < item.box.top + item.box.height) continue
    if (other.box.top >= bottom) continue
    const shared = Math.min(item.box.left + item.box.width, other.box.left + other.box.width)
      - Math.max(item.box.left, other.box.left)
    if (shared < minWidth) continue
    if (!hit || other.box.top < hit.box.top) hit = other
  }
  return hit
}

const label = (item) => (item.excerpt
  ? `${item.id}「${item.excerpt}」`
  : item.id)

/** 单页体检。返回结构化数据（格式化在 formatInspect）。 */
export function inspectSlide(slide, index, page = { W: CANVAS_W, H: CANVAS_H }) {
  const elements = (Array.isArray(slide?.elements) ? slide.elements : [])
    .map((element, order) => measureElement(element, order))
  const issues = []
  const push = (severity, code, element, message, extra = {}) => {
    issues.push({ severity, code, element, message, ...extra })
  }

  for (const item of elements) {
    const { box } = item
    const visual = item.holder || item.type === 'image' || item.type === 'chart'
      || item.type === 'table' || item.type === 'latex'

    /* 越界按文本框判、贴边按字墨判——两件事的意思不同：
     *   越界 = 元素的「框」跑到画布外（框在画布外，改文案/换对齐就会真的被裁），必须是 error；
     *   贴边 = 看得见的字离边太近，是观感提示；框宽但字短不算（真实反例：用户把封面副标题
     *          框拖到 x=107、宽 880，右边界 987，可是那行只写 20 个字，离边还有 400 多像素）。
     * 竖直方向贴边用 max(盒高, 所需高)：文字挤出去的那部分是真的会顶到边。 */
    const ink = item.holder
      ? { left: item.glyph.left, top: box.top, width: item.glyph.width, height: Math.max(item.glyph.height, item.need) }
      : box

    if (visual && (box.left < -1 || box.top < -1
      || box.left + box.width > page.W + 1 || box.top + box.height > page.H + 1)) {
      const parts = []
      if (box.left < -1) parts.push(`左边超出 ${Math.round(-box.left)}px`)
      if (box.top < -1) parts.push(`上边超出 ${Math.round(-box.top)}px`)
      if (box.left + box.width > page.W + 1) parts.push(`右边到 ${Math.round(box.left + box.width)}（画布 ${Math.round(page.W)}）`)
      if (box.top + box.height > page.H + 1) parts.push(`下边到 ${Math.round(box.top + box.height)}（画布 ${Math.round(page.H)}）`)
      push('error', 'outside', item.id, `${item.id} 越出画布：${parts.join('，')}，会被裁掉`)
    }

    if (visual && (ink.left < EDGE || ink.top < EDGE
      || ink.left + ink.width > page.W - EDGE || ink.top + ink.height > page.H - EDGE)) {
      push('info', 'near-edge', item.id,
        `${item.id} 距画布边缘不足 ${EDGE}px（版心留白是 60px），贴着边会显得局促`)
    }

    if (!item.holder) continue
    /* 空文案不报：版式里 sub/foot/kicker 允许为空，那是设计上的空槽位，
       每条都报一次只会把真正的问题淹掉。 */
    if (!item.text) continue
    if (item.fontSize < MIN_FONT) {
      push('warning', 'font-small', item.id, `${label(item)} 字号 ${item.fontSize}px，投影上读不清（正文至少 ${MIN_FONT}px）`)
    }
    if (item.truncated) {
      push('info', 'truncated', item.id, `${label(item)} 以「…」结尾：这句话被版面截掉了尾巴`)
    }
    const overflow = overflowOf({ need: item.need, height: box.height, fontSize: item.fontSize })
    if (overflow) {
      const target = collisionBelow(item, elements)
      const where = target
        ? `，会压住下面 ${target.excerpt ? `${target.id}「${target.excerpt}」` : target.id}`
        : '，文字会溢到框外'
      /* 压到别的元素 = 必须处理（error）；只是自己长出去了 = 先看一眼（warning）。 */
      push(target ? 'error' : overflow.severity, 'text-overflow', item.id,
        `${label(item)} ${item.fontSize}px 排 ${item.lines} 行要 ${item.need}px，盒子只有 ${Math.round(box.height)}px（多 ${overflow.spill}px）${where}`,
        { need: item.need, box: Math.round(box.height), lines: item.lines, collidesWith: target ? target.id : '' })
    }
  }

  /* 重叠：按「字墨矩形」比，不按文本框比。
   * 文本框是版面给的槽位，通常比字宽得多；拿它去比会把「标题很短、图在右边」判成重叠。 */
  const overlapping = elements.filter((item) => item.holder || item.type === 'image')
  for (let i = 0; i < overlapping.length; i++) {
    for (let j = i + 1; j < overlapping.length; j++) {
      const a = overlapping[i]
      const b = overlapping[j]
      if (a.holder && !a.text) continue
      if (b.holder && !b.text) continue
      if (!a.holder && !b.holder) continue
      const shared = overlapArea(a.glyph, b.glyph)
      if (shared <= 0) continue
      const minArea = Math.min(areaOf(a.glyph), areaOf(b.glyph))
      if (minArea <= 0) continue
      const ratio = shared / minArea
      if (ratio <= OVERLAP_WARN) continue
      push(ratio > OVERLAP_ERROR ? 'error' : 'warning', 'overlap', `${a.id},${b.id}`,
        `${a.id}${a.excerpt ? `「${a.excerpt}」` : ''} 与 ${b.id}${b.excerpt ? `「${b.excerpt}」` : ''} 重叠 ${Math.round(ratio * 100)}%`,
        { elements: [a.id, b.id], ratio: Number(ratio.toFixed(2)) })
    }
  }

  const errors = issues.filter((issue) => issue.severity === 'error').length
  const warnings = issues.filter((issue) => issue.severity === 'warning').length
  return {
    index,
    no: index + 1,
    id: String(slide?.id || ''),
    layout: layoutOfSlide(slide),
    background: slide?.background?.color || '',
    elements,
    issues,
    errors,
    warnings,
  }
}

/**
 * 体检一份 deck（或其中一页）。
 * @param {object} deck
 * @param {{only?: number}} [options] only = 页下标（0 起）
 */
export function inspectDeck(deck, { only = null } = {}) {
  const slides = Array.isArray(deck?.slides) ? deck.slides : []
  const W = Number(deck?.viewportSize) || CANVAS_W
  const H = W * (Number(deck?.viewportRatio) || CANVAS_H / CANVAS_W)
  const page = { W, H }
  const pages = []
  slides.forEach((slide, index) => {
    if (only != null && index !== only) return
    const result = inspectSlide(slide, index, page)
    pages.push({ ...result, focus: only != null })
  })
  const issues = pages.reduce((sum, item) => sum + item.issues.length, 0)
  return {
    page,
    pages,
    totals: {
      pages: pages.length,
      pagesWithIssues: pages.filter((item) => item.issues.length > 0).length,
      issues,
      errors: pages.reduce((sum, item) => sum + item.errors, 0),
      warnings: pages.reduce((sum, item) => sum + item.warnings, 0),
      elements: pages.reduce((sum, item) => sum + item.elements.length, 0),
    },
  }
}

const markOf = (item, page) => {
  const mine = page.issues.filter((issue) => String(issue.element).split(',').includes(item.id))
  if (!mine.length) return 'ok'
  const order = { error: 2, warning: 1, info: 0 }
  const worst = mine.reduce((a, b) => (order[b.severity] > order[a.severity] ? b : a))
  const code = {
    'text-overflow': '溢出', outside: '越界', overlap: '重叠',
    'font-small': '字号小', truncated: '截断', 'near-edge': '贴边',
  }[worst.code] || worst.code
  return `${worst.severity === 'error' ? '✗' : '!'}${code}`
}

/** 元素一行：id 类型 位置 尺寸 字号 行数/所需 盒高 判定 摘要。 */
function elementLine(item, page) {
  const { box } = item
  const geom = `${Math.round(box.left)},${Math.round(box.top)} ${Math.round(box.width)}×${Math.round(box.height)}`
  const head = `${item.id || '(无 id)'} ${item.kind} ${geom}`
  const text = item.holder
    ? ` ${item.fontSize}px ${item.lines}行/需${item.need} 盒${Math.round(box.height)}`
    : ''
  const mark = markOf(item, page)
  const tail = item.excerpt ? ` 「${item.excerpt}」` : ''
  return `${head}${text} [${mark}]${tail}`
}

/** 给人（和模型）读的报告。 */
export function formatInspect(report, { verbose = false } = {}) {
  const { totals, pages } = report
  const lines = []
  lines.push(`版面体检 · ${totals.pages} 页 · ${totals.elements} 个元素 · 有问题 ${totals.pagesWithIssues} 页（error ${totals.errors} / warning ${totals.warnings}）`)
  if (!totals.pages) return lines.concat('（没有匹配的页）').join('\n')
  for (const page of pages) {
    const title = [`第 ${page.no} 页`, page.layout || '', `${page.elements.length} 个元素`]
    if (page.issues.length) title.push(`问题 ${page.issues.length}`)
    else title.push('无问题')
    lines.push(title.filter(Boolean).join(' · '))
    const showAll = verbose || page.focus || page.issues.length > 0
    if (!showAll) continue
    const touched = new Set()
    for (const issue of page.issues) for (const id of String(issue.element).split(',')) touched.add(id)
    for (const item of page.elements) {
      if (verbose || page.focus || touched.has(item.id)) lines.push('  ' + elementLine(item, page))
    }
    for (const issue of page.issues) lines.push(`  → ${issue.message}`)
  }
  return lines.join('\n')
}

/**
 * 页码解析：`3` / `#p3` / `p3` / slide id / 标题片段 都能定位。
 * @returns {number|null|-1|-2} 页下标（0 起）/ 未指定 / 越界 / 找不到
 */
export function resolveSlide(deck, ref) {
  if (ref == null || ref === '') return null
  const slides = Array.isArray(deck?.slides) ? deck.slides : []
  const raw = String(ref).trim()
  const numeric = raw.replace(/^[#p]+/i, '')
  if (/^\d+$/.test(numeric)) {
    const no = Number(numeric)
    return no >= 1 && no <= slides.length ? no - 1 : -1
  }
  const byId = slides.findIndex((slide) => String(slide?.id || '') === raw)
  if (byId >= 0) return byId
  const needle = raw.toLowerCase()
  const byTitle = slides.findIndex((slide) => (slide?.elements || []).some((element) => (
    textHolder(element) && String(plainOf(htmlOf(element))).toLowerCase().includes(needle)
  )))
  return byTitle >= 0 ? byTitle : -2
}

export { LINE_HEIGHT }
