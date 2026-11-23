/** 排版引擎（7 + 3 版式 × 4 预设）：大纲 → 专业排版 slides（纯 deck 域）。 */
import { makeChartElement } from './chart.js'
import { makeTableElement } from './table.js'
import { makeFormulaElement, renderFormula } from './formula.js'
/* 强调色也要满足对比度：换底色后 accent 可能不够看（见 withOverrides）。 */
import { ensureContrast, parseColor, relativeLuminance } from './color.js'
/* 数字要多大才排得下一行：和体检/审计同一把尺子，避免「版式按 60px 排、体检按另一套算」。 */
import { emUnits } from './measure.js'
/* HTML 转义全仓只留一份（core/text.js）；本文件原先自带一份没有 null 保护的实现。 */
import { escapeHtml } from './text.js'
/* ===================== 设计系统与排版引擎（2026-10-21） =====================
 * 目标：一次 ppt_deck 调用产出「结构完整、版式统一、对比度正确」的 deck。
 * 约束内置：60px 网格边距、标题/正文/注释三级字号、要点数自适应、
 * 强调色只用于标题装饰与关键数字。 */
export const PRESETS = {
  clean:    { bg:'#ffffff', fg:'#1f2d3d', muted:'#5b6472', card:'#f3f4f6', accent:'#2563eb', accent2:'#c2410c' },
  business: { bg:'#0f2740', fg:'#ffffff', muted:'#b8c4d0', card:'#16324f', accent:'#e0a33a', accent2:'#5aa9e6' },
  /* warm：muted/accent 经对比度求解固化（2026-11-01 进化轮发现原值对 bg/card
   * 只有 3.86-4.00:1，低于 WCAG 4.5:1，导致 compose 产出被自家 ppt_audit 打 block）。 */
  warm:     { bg:'#fbf7f0', fg:'#3b2f2a', muted:'#67594f', card:'#f2e9dd', accent:'#a6431f', accent2:'#2e7d32' },
  tech:     { bg:'#0b1020', fg:'#e8efff', muted:'#93a4c4', card:'#141b31', accent:'#22d3ee', accent2:'#a78bfa' },
}
const GRID = { W: 1000, H: 562.5, pad: 60, titleTop: 46, bodyTop: 150 }
const tidy = (s, max) => {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}
const textEl = (id, x, y, w, h, html, opts = {}) => ({
  type: 'text', id, left: x, top: y, width: w, height: h,
  content: `<p style="font-size: ${opts.size || 20}px;${opts.color ? ' color:' + opts.color + ';' : ''}${opts.align ? ' text-align:' + opts.align + ';' : ''}">${opts.bold ? '<strong>' + html + '</strong>' : html}</p>`,
  defaultColor: opts.color || '#333333', defaultFontName: '', fixedRatio: false, rotate: 0,
})
const shapeEl = (id, x, y, w, h, fill, rotate = 0) => ({
  type: 'shape', id, left: x, top: y, width: w, height: h,
  path: 'M 0 0 L 200 0 L 200 200 L 0 200 Z', viewBox: [200, 200],
  fill, fixedRatio: false, rotate,
})
/* fit 保留签名但不再写入 clip：PPTist 的 clip 是裁剪范围 {shape,range}，不是 object-fit；
 * 写 {type:'cover'} 会让整张图渲染空白（2026-11 事故）。不裁剪=null，与 ppt_image 一致。 */
const imageEl = (id, x, y, w, h, src, fit = 'cover') => ({
  type: 'image', id, left: x, top: y, width: w, height: h,
  src: String(src || ''), clip: null, fixedRatio: false, rotate: 0,
})
/** 页级 background / accent 覆盖：一张 deck 里允许单页换底色，但仍出自同一份预设。
 *  换底色必须连带换字色，否则深底配深字——审计会判对比度不足，模型也看不出来。
 *  亮度统一走 core/color.js：之前这里自带一份只认 #rrggbb 的实现，遇到 `black`
 *  这类具名色返回 null，整个深底分支被跳过（黑底上留着深蓝标题和浅灰卡片）。 */
const bgLuminance = (c) => (parseColor(c) ? relativeLuminance(c) : null)
const withOverrides = (P, o = {}) => {
  const out = { ...P }
  if (o.background) {
    out.bg = o.background
    const l = bgLuminance(o.background)
    if (l != null) {
      const dark = l < 0.45
      out.fg = dark ? '#ffffff' : '#1f2d3d'
      out.muted = dark ? '#c9d3e0' : '#5b6472'
      out.card = dark ? '#1b2740' : '#f3f4f6'
    }
  }
  if (o.accent) out.accent = o.accent
  /* 强调色是按预设底色挑的：换底色之后它可能不够看（近黑底上的蓝只有 2.9:1）。
   * 字色跟着底色换，强调色也必须跟着——否则 kicker/大数字全被审计判 contrast。
   * 已经在门限之上的保持原样（幂等，不改变预设观感）。 */
  out.accent = ensureContrast(out.accent, out.bg, 4.5)
  /* 卡片上的强调色（两栏标题等）实际压在 card 上，不是 bg 上：深底换色后
   * card 比 bg 亮，只按 bg 求对比度仍会被审计判 3.2:1。取更亮的那层为准。 */
  out.accent = ensureContrast(out.accent, out.card, 4.5)
  out.accent2 = ensureContrast(out.accent2, out.bg, 3)
  out.accent2 = ensureContrast(out.accent2, out.card, 3)
  return out
}
const bgOf = (P, override) => ({ type: 'solid', color: override || P.bg })

/* ---- 图表 / 表格 / 公式：也是版式，不是元素级逃生口 ----
 * 它们以前只能靠 ppt_chart / ppt_table / ppt_formula 事后往画布上加，
 * 于是「稿件里没有它们的位置」→ 每次改稿都被重排掉。现在它们各占一个版式：
 * 数据写在稿件里，几何由版式给，deck 仍然是稿件的纯函数。 */

/** 版式页的标题条（图表/表格/公式页共用）。 */
function headEls(P, s, i, prefix, maxTitle = 24) {
  return [
    textEl(`lt_${prefix}_title_${i}`, GRID.pad, GRID.titleTop, GRID.W - GRID.pad * 2, 70,
      escapeHtml(tidy(s.title || '', maxTitle)), { size: 32, color: P.fg, bold: true }),
    shapeEl(`lt_${prefix}_line_${i}`, GRID.pad, 128, 90, 4, P.accent),
  ]
}

function layoutTable(P, s, i) {
  const rows = Array.isArray(s.rows) ? s.rows : []
  const head = !!s.header
  const cellH = Math.max(30, Math.min(44, Math.round(380 / Math.max(rows.length, 1))))
  /* 深底时表头底色用 card、字色用 fg：tint(accent) 是浅色，配白字会看不清。 */
  const styled = rows.map((row, r) => row.map((cell) => ({
    text: String(cell == null ? '' : cell),
    /* 样式键要平铺在单元格上（normalizeCell 就是逐键读的），不要包一层 style。 */
    color: P.fg,
    ...(head && r === 0 ? { bold: true, backcolor: P.card } : {}),
  })))
  const el = makeTableElement({
    id: `lt_tbl_${i}`,
    rows: styled,
    header: head,
    themeColor: P.accent,
    cellMinHeight: cellH,
    width: GRID.W - GRID.pad * 2,
    left: GRID.pad,
    top: 160,
  })
  return {
    id: `lt_table_${i}`,
    background: bgOf(P, s.background),
    elements: [...headEls(P, s, i, 'tbl'), el],
  }
}

function layoutChart(P, s, i) {
  const data = s.chartData && typeof s.chartData === 'object' ? s.chartData : { labels: [], values: [] }
  const hasData = Array.isArray(data.series) ? data.series.length > 0 : Array.isArray(data.values) && data.values.length > 0
  const body = hasData
    ? makeChartElement({
      id: `lt_chart_${i}`,
      chartType: s.chartType || 'bar',
      data,
      options: s.chartOptions,
      themeColors: [P.accent, P.accent2, P.fg],
      textColor: P.fg,
      left: GRID.pad,
      top: 150,
      width: GRID.W - GRID.pad * 2,
      height: 370,
    })
    /* 没有数据时不要抛错（那会让整份稿编译失败）：给一个明确的占位，
     * 问题由编译器的 chart-empty 警告报出来。 */
    : textEl(`lt_chart_empty_${i}`, GRID.pad, 240, GRID.W - GRID.pad * 2, 80,
      escapeHtml('（这一页还没有图表数据）'), { size: 18, color: P.muted, align: 'center' })
  return {
    id: `lt_chart_page_${i}`,
    background: bgOf(P, s.background),
    elements: [...headEls(P, s, i, 'cht'), body],
  }
}

function layoutFormula(P, s, i) {
  const latex = String(s.latex || '')
  /* 没有公式时不要抛（throw 会让整份稿编译失败），给占位并让编译器的
   * layout-needs-formula 报出来。 */
  const body = latex.trim()
    ? (() => {
      const rendered = renderFormula(latex)
      const k = Math.min(1, 840 / rendered.viewBox[0], 280 / rendered.viewBox[1])
      const w = Math.round(rendered.viewBox[0] * k)
      const h = Math.round(rendered.viewBox[1] * k)
      return makeFormulaElement({
        id: `lt_fml_${i}`,
        latex,
        path: rendered.path,
        viewBox: rendered.viewBox,
        color: P.fg,
        strokeWidth: 2,
        width: w,
        height: h,
        left: Math.round((GRID.W - w) / 2),
        top: 150 + Math.round((280 - h) / 2),
      })
    })()
    : textEl(`lt_fml_empty_${i}`, GRID.pad, 240, GRID.W - GRID.pad * 2, 80,
      escapeHtml('（这一页还没有公式）'), { size: 18, color: P.muted, align: 'center' })
  return {
    id: `lt_formula_${i}`,
    background: bgOf(P, s.background),
    elements: [
      ...headEls(P, s, i, 'fml', 30),
      body,
      textEl(`lt_fml_cap_${i}`, GRID.pad, 470, GRID.W - GRID.pad * 2, 44,
        escapeHtml(tidy(s.caption || '', 60)), { size: 16, color: P.muted, align: 'center' }),
    ],
  }
}

function layoutCover(P, s, i) {
  const W = GRID.W, pad = GRID.pad
  /* 有图时标题列收窄到 520，图占右侧 320×280——几何仍由版式决定，
   * 模型只说「这一页有图」，不碰坐标。 */
  const hasImg = !!s.image
  const tw = hasImg ? 520 : W - pad * 2
  const els = [
    shapeEl(`lt_cover_bar_${i}`, 0, 0, W, 14, P.accent),
    textEl(`lt_cover_kicker_${i}`, pad, 120, tw, 30,
      escapeHtml(tidy(s.kicker || '', 40)), { size: 16, color: P.accent, bold: true }),
    textEl(`lt_cover_title_${i}`, pad, 160, tw, 120,
      escapeHtml(tidy(s.title || '', 30)), { size: 50, color: P.fg, bold: true }),
    textEl(`lt_cover_sub_${i}`, pad, 300, tw, 70,
      escapeHtml(tidy(s.subtitle || '', 60)), { size: 21, color: P.muted }),
    shapeEl(`lt_cover_line_${i}`, pad, 400, 120, 4, P.accent),
    textEl(`lt_cover_foot_${i}`, pad, 470, tw, 30,
      escapeHtml(tidy(s.foot || '', 50)), { size: 13, color: P.muted }),
  ]
  if (hasImg) els.push(imageEl(`lt_cover_img_${i}`, 620, 110, 320, 280, s.image))
  return { id: `lt_cover_${i}`, background: bgOf(P, s.background), elements: els }
}

function layoutSection(P, s, i) {
  const W = GRID.W, pad = GRID.pad
  const n = String(s.index != null ? s.index : '').padStart(2, '0')
  return {
    id: `lt_section_${i}`, background: bgOf(P, s.background), elements: [
      textEl(`lt_sec_num_${i}`, pad, 120, 160, 120, escapeHtml(n || '—'),
        { size: 72, color: P.accent, bold: true }),
      textEl(`lt_sec_title_${i}`, pad, 250, W - pad * 2, 90,
        escapeHtml(tidy(s.title || '', 30)), { size: 40, color: P.fg, bold: true }),
      shapeEl(`lt_sec_line_${i}`, pad, 350, 100, 4, P.accent),
      textEl(`lt_sec_sub_${i}`, pad, 380, W - pad * 2, 60,
        escapeHtml(tidy(s.subtitle || '', 70)), { size: 18, color: P.muted }),
    ],
  }
}

function layoutBullets(P, s, i) {
  const W = GRID.W, pad = GRID.pad
  const items = (s.bullets || []).slice(0, 6).map(b =>
    typeof b === 'string' ? { text: b } : b)
  const size = items.length <= 3 ? 22 : items.length === 4 ? 20 : 18
  const hasImg = !!s.image
  const contentW = hasImg ? 540 : W - pad * 2
  const els = [
    textEl(`lt_b_title_${i}`, pad, GRID.titleTop, contentW, 70,
      escapeHtml(tidy(s.title || '', 28)), { size: 32, color: P.fg, bold: true }),
    shapeEl(`lt_b_line_${i}`, pad, 128, 90, 4, P.accent),
  ]
  items.forEach((b, k) => {
    const y = GRID.bodyTop + 8 + k * (b.detail ? 74 : 62)
    els.push(shapeEl(`lt_b_dot_${i}_${k}`, pad + 2, y + 9, 8, 8, P.accent))
    /* 单行框（34px）按 22px 字号最多容纳 ~36 个 CJK 字符：上限从 40 收紧到 36，
     * 否则满长度纯中文要点会折行溢出，被 ppt_audit 判 text-overflow（2026-11-01）。 */
    els.push(textEl(`lt_b_txt_${i}_${k}`, pad + 26, y, contentW - 26, 34,
      escapeHtml(tidy(b.text || '', hasImg ? 26 : 36)), { size, color: P.fg }))
    if (b.detail) {
      els.push(textEl(`lt_b_det_${i}_${k}`, pad + 26, y + 32, contentW - 26, 28,
        escapeHtml(tidy(b.detail, 60)), { size: 14, color: P.muted }))
    }
  })
  if (hasImg) els.push(imageEl(`lt_b_img_${i}`, 620, 150, 310, 310, s.image))
  return { id: `lt_bullets_${i}`, background: bgOf(P, s.background), elements: els }
}

function layoutTwo(P, s, i) {
  const W = GRID.W, pad = GRID.pad
  const cw = (W - pad * 2 - 24) / 2
  const col = (side, data, x) => {
    const els = [
      shapeEl(`lt_two_card_${i}_${side}`, x, 150, cw, 330, P.card),
      textEl(`lt_two_h_${i}_${side}`, x + 24, 172, cw - 48, 40,
        escapeHtml(tidy((data && data.heading) || '', 20)), { size: 22, color: P.accent, bold: true }),
    ]
    ;((data && data.bullets) || []).slice(0, 4).forEach((b, k) => {
      els.push(textEl(`lt_two_b_${i}_${side}_${k}`, x + 24, 226 + k * 56, cw - 48, 48,
        escapeHtml(tidy(b, 30)), { size: 17, color: P.fg }))
    })
    return els
  }
  return {
    id: `lt_two_${i}`, background: bgOf(P, s.background), elements: [
      textEl(`lt_two_title_${i}`, pad, GRID.titleTop, W - pad * 2, 70,
        escapeHtml(tidy(s.title || '', 26)), { size: 30, color: P.fg, bold: true }),
      ...col('l', s.left, pad),
      ...col('r', s.right, pad + cw + 24),
    ],
  }
}

/** stat 数字的字号：按最长的那一组算，保证每组数字都在一行里。
 *  60px 是设计意图（大数字），但「1798.95万」「3.68 万亿元」这种带单位的值
 *  在 277px 的列里 60px 排不下，会折成两行压住下面的标签——版式自己算得出该用多大，
 *  就不该把这个判断推给模型（它会去改坐标，下次改稿又被打回）。
 *  下限 34px：再小就不算「大数字」了，那时候该改的是文案。 */
function statFontSize(values, columnWidth) {
  const widest = values.reduce((max, value) => Math.max(max, emUnits(value)), 0)
  if (!widest) return 60
  /* 留 8px 给行盒的左右余量（实测 60px 数字在 277px 列里贴边会触发浏览器折行）。 */
  const fit = Math.floor((columnWidth - 8) / widest)
  return Math.max(34, Math.min(60, fit))
}

function layoutStat(P, s, i) {
  const W = GRID.W, pad = GRID.pad
  const stats = (s.stats || []).slice(0, 3)
  const n = Math.max(1, stats.length)
  const cw = (W - pad * 2 - (n - 1) * 24) / n
  const valueSize = statFontSize(stats.map((st) => String(st.value || '')), cw)
  const els = [
    textEl(`lt_st_title_${i}`, pad, GRID.titleTop, W - pad * 2, 70,
      escapeHtml(tidy(s.title || '', 26)), { size: 30, color: P.fg, bold: true }),
  ]
  stats.forEach((st, k) => {
    const x = pad + k * (cw + 24)
    els.push(shapeEl(`lt_st_card_${i}_${k}`, x, 150, cw, 260, P.card))
    els.push(textEl(`lt_st_val_${i}_${k}`, x, 190, cw, 110,
      escapeHtml(tidy(st.value || '', 10)), { size: valueSize, color: P.accent, bold: true, align: 'center' }))
    els.push(textEl(`lt_st_lab_${i}_${k}`, x, 310, cw, 60,
      escapeHtml(tidy(st.label || '', 20)), { size: 16, color: P.muted, align: 'center' }))
  })
  if (s.note) {
    els.push(textEl(`lt_st_note_${i}`, pad, 450, W - pad * 2, 40,
      escapeHtml(tidy(s.note, 80)), { size: 14, color: P.muted }))
  }
  return { id: `lt_stat_${i}`, background: bgOf(P, s.background), elements: els }
}

function layoutQuote(P, s, i) {
  const W = GRID.W, pad = GRID.pad
  return {
    id: `lt_quote_${i}`, background: bgOf(P, s.background), elements: [
      shapeEl(`lt_q_bar_${i}`, pad, 150, 6, 200, P.accent),
      textEl(`lt_q_txt_${i}`, pad + 30, 150, W - pad * 2 - 30, 200,
        escapeHtml(tidy(s.quote || '', 120)), { size: 28, color: P.fg }),
      textEl(`lt_q_author_${i}`, pad + 30, 380, W - pad * 2 - 30, 40,
        escapeHtml(tidy(s.author || '', 30)), { size: 16, color: P.muted }),
    ],
  }
}

function layoutEnd(P, s, i) {
  const W = GRID.W
  const pad = GRID.pad
  return {
    id: `lt_end_${i}`, background: bgOf(P, s.background), elements: [
      shapeEl(`lt_end_bar_${i}`, 0, GRID.H - 14, W, 14, P.accent),
      textEl(`lt_end_title_${i}`, pad, 200, W - pad * 2, 90,
        escapeHtml(tidy(s.title || '谢谢观看', 20)), { size: 44, color: P.fg, bold: true, align: 'center' }),
      textEl(`lt_end_sub_${i}`, pad, 300, W - pad * 2, 60,
        escapeHtml(tidy(s.subtitle || '', 60)), { size: 18, color: P.muted, align: 'center' }),
    ],
  }
}

export function buildDeck(input) {
  const presetName = PRESETS[input.preset] ? input.preset : 'clean'
  const P = withOverrides(PRESETS[presetName], input)
  const slides = (input.slides || []).slice(0, 30).map((s, i) => withNotes(buildSlide(P, s, i), s))
  if (!slides.length) throw new Error('slides 不能为空')
  return {
    title: tidy(input.title || '未命名演示', 40),
    slides,
    theme: { themeColors: [P.accent, P.accent2, P.fg], fontColor: P.fg, backgroundColor: P.bg },
  }
}

/** 演讲者备注和背景一样，属于「稿件能表达的视觉层」，不是 deck 侧独有字段。 */
function withNotes(slide, spec) {
  if (spec && spec.notes) slide.notes = String(spec.notes)
  return slide
}

/** 构建单页 slide（ppt_page 用），跳过 deck 级 theme/title 构建。 */
export function buildSlide(P, spec, index) {
  const presetName = typeof P === 'string' ? (PRESETS[P] ? P : 'clean') : null
  const base = presetName ? PRESETS[presetName] : P
  const preset = withOverrides(base, spec)
  const slide = (() => {
    switch (spec.layout) {
      case 'cover': return layoutCover(preset, spec, index)
      case 'section': return layoutSection(preset, spec, index)
      case 'two': return layoutTwo(preset, spec, index)
      case 'stat': return layoutStat(preset, spec, index)
      case 'quote': return layoutQuote(preset, spec, index)
      case 'table': return layoutTable(preset, spec, index)
      case 'chart': return layoutChart(preset, spec, index)
      case 'formula': return layoutFormula(preset, spec, index)
      case 'end': return layoutEnd(preset, spec, index)
      default: return layoutBullets(preset, spec, index)
    }
  })()
  return withNotes(slide, spec)
}

export { escapeHtml } from './text.js'
