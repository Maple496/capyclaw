/**
 * 稿件编译器：版式 spec → deck（复用 core/deck-layout.js 的 7 版式 × 4 预设）。
 *
 * 这一层的核心职责不是"排版"（排版已经在引擎里），而是**不许静默近似**：
 * 任何截断、丢弃、推断、未知字段都必须变成结构化 finding 返回给调用方。
 * 没有这一条，稿件真源就退化成一个更隐蔽的猜谜游戏。
 */
import { buildDeck, buildSlide } from '../deck-layout.js'
import { normalizeColor } from '../color.js'
import { parseManuscript } from './parse.mjs'

/**
 * 引擎接受的容量上限。**这是临时镜像**，真实来源应当是版式注册表
 * （core/deck-layout.js 里各处 tidy(..., N) 与 slice(0, N)）。
 * 镜像的代价是双份维护；做注册表时这些数字应当由注册表导出、engine 反向 import。
 */
export const CAPS = {
  cover: { title: 30, kicker: 40, subtitle: 60, foot: 50 },
  section: { title: 30, subtitle: 70 },
  bullets: { title: 28, item: 36, detail: 60 },
  two: { title: 26, heading: 20, item: 30 },
  stat: { title: 26, value: 10, label: 20, note: 80 },
  table: { title: 30 },
  chart: { title: 30 },
  formula: { title: 30, caption: 60 },
  quote: { quote: 120, author: 30 },
  end: { title: 20, subtitle: 60 },
}

export const LIMITS = { slides: 30, bullets: 6, twoBullets: 4, stats: 3 }

const EMPTY_DECK = { title: '', slides: [], theme: null }

/** 图表围栏的迷你语法：每行 `键: 值`，series 用 `;` 或 `|` 分隔多组。
 *  为什么不用 JSON：模型写 JSON 容易错一个逗号就整页挂掉，而这里错一个键只是少一条序列。 */
function parseChartFence(text, page, findings) {
  const out = { type: 'bar', labels: [], series: [], legends: [], options: {} }
  const nums = (s) => s.split(',').map((x) => Number(x.trim())).filter((n) => Number.isFinite(n))
  const strs = (s) => s.split(',').map((x) => x.trim()).filter(Boolean)
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const i = line.indexOf(':')
    if (i < 0) continue
    const k = line.slice(0, i).trim().toLowerCase()
    const v = line.slice(i + 1).trim()
    if (k === 'type') out.type = v || 'bar'
    else if (k === 'labels') out.labels = strs(v)
    else if (k === 'series' || k === 'values') out.series = v.split(/[;|]/).map(nums).filter((a) => a.length)
    else if (k === 'legends') out.legends = strs(v)
    else if (k === 'smooth') out.options.lineSmooth = /^(true|1|yes)$/i.test(v)
    else if (k === 'stack') out.options.stack = /^(true|1|yes)$/i.test(v)
    else if (k === 'horizontal') out.options.horizontalBars = /^(true|1|yes)$/i.test(v)
    else findings.push({ level: 'warn', kind: 'chart-key', where: page.id, message: `chart 围栏里未知的键「${k}」，已忽略` })
  }
  if (!out.series.length && page.fence) {
    findings.push({ level: 'warn', kind: 'chart-empty', where: page.id, message: 'chart 围栏里没有 series，这一页只会画出空坐标轴' })
  }
  if (out.labels.length && out.series.length && out.labels.length !== out.series[0].length) {
    findings.push({ level: 'warn', kind: 'chart-labels-mismatch', where: page.id, message: `labels ${out.labels.length} 个，但第一组 series 有 ${out.series[0].length} 个值` })
  }
  return out
}

function pageSpec(page, findings) {
  const f = page.fields
  const where = page.id
  const used = new Set()
  const spec = { layout: page.layout }

  const put = (key, value) => {
    if (value == null || value === '') return
    spec[key] = value
    used.add(key)
  }

  switch (page.layout) {
    case 'cover':
      put('title', page.title); put('kicker', f.kicker); put('subtitle', f.subtitle); put('foot', f.foot)
      break
    case 'section': {
      put('title', page.title); put('subtitle', f.subtitle)
      if (f.index != null && f.index !== '') {
        const n = Number(f.index)
        if (Number.isFinite(n)) spec.index = n
        else findings.push({ level: 'warn', kind: 'bad-index', where, message: `index 不是数字：「${f.index}」` })
      }
      used.add('index')
      break
    }
    case 'two': {
      put('title', page.title)
      const g = page.groups.slice(0, 2)
      const side = (i) => (g[i] ? { heading: g[i].heading, bullets: g[i].bullets.map((b) => b.text) } : { heading: '', bullets: [] })
      spec.left = side(0)
      spec.right = side(1)
      used.add('left'); used.add('right')
      if (page.groups.length > 2) {
        findings.push({ level: 'warn', kind: 'dropped', where, message: `two 只支持左右两栏，第 3 栏起 ${page.groups.length - 2} 栏被丢弃` })
      }
      break
    }
    case 'stat': {
      put('title', page.title); put('note', f.note)
      spec.stats = page.table.map((r) => ({ value: r[0] || '', label: r[1] || '' }))
      used.add('stats')
      break
    }
    case 'quote':
      spec.quote = page.quoteLines.join(' ')
      spec.author = f.author || page.authorHint || ''
      used.add('quote'); used.add('author')
      break
    case 'table': {
      put('title', page.title)
      spec.rows = page.table.map((r) => r.slice())
      spec.header = true
      used.add('rows'); used.add('header')
      break
    }
    case 'chart': {
      put('title', page.title)
      const c = parseChartFence(page.fence ? page.fence.text : '', page, findings)
      spec.chartType = c.type
      spec.chartData = { labels: c.labels, series: c.series, legends: c.legends }
      if (Object.keys(c.options).length) spec.chartOptions = c.options
      used.add('chart'); used.add('chartType'); used.add('chartData'); used.add('chartOptions')
      break
    }
    case 'formula': {
      put('title', page.title)
      spec.latex = page.latex
      used.add('latex')
      put('caption', f.caption)
      break
    }
    case 'end':
      put('title', page.title || '谢谢观看'); put('subtitle', f.subtitle)
      break
    default:
      put('title', page.title)
      spec.bullets = page.bullets.map((b) => (b.detail ? { text: b.text, detail: b.detail } : b.text))
      used.add('bullets')
      break
  }

  /* 视觉层：底色、强调色、备注、图片都属于稿件，不属于 deck 侧后处理。
   * 图片只有 cover / bullets 有位置（版式自带图位），别的版式要说出来而不是静默丢掉。 */
  const color = (key) => {
    const v = f[key]
    if (!v) return
    used.add(key)
    /* 色名也收：「navy」「黑色」都归一成 hex，deck 里只留 CSS 认得的写法。
       认不出的值不静默吞掉——说出来，否则调用方以为改了色。 */
    const hex = normalizeColor(v)
    if (hex) spec[key] = hex
    else findings.push({ level: 'warn', kind: 'bad-color', where, message: `${key} 不是可识别的颜色：「${v}」` })
  }
  color('background')
  color('accent')
  if (f.notes) { spec.notes = f.notes; used.add('notes') }
  const img = page.image || f.image
  if (img) {
    used.add('image')
    if (page.layout === 'cover' || page.layout === 'bullets') spec.image = img
    else findings.push({ level: 'warn', kind: 'image-ignored', where, message: `${page.layout} 版式没有图片位；图片只在 cover / bullets 生效` })
  }

  for (const key of Object.keys(f)) {
    if (!used.has(key)) {
      findings.push({ level: 'warn', kind: 'field-ignored', where, message: `${page.layout} 版式不接受字段「${key}」，内容未进入 deck` })
    }
  }
  return spec
}

/** 截断检查：引擎的 tidy() 会 slice + 省略号，这里把它变成可读的报告。 */
function checkTruncation(page, spec, findings) {
  const caps = CAPS[page.layout] || {}
  const hit = (field, value, cap) => {
    if (!cap || value == null) return
    const s = String(value)
    if (s.length <= cap) return
    findings.push({
      level: 'warn', kind: 'truncated', where: page.id, field,
      message: `${field} ${s.length} 字 > 容量 ${cap}，将被截断为「${s.slice(0, cap - 1)}…」`,
    })
  }
  switch (page.layout) {
    case 'table':
    case 'chart':
      hit('title', spec.title, caps.title)
      break
    case 'formula':
      hit('title', spec.title, caps.title); hit('caption', spec.caption, caps.caption)
      break
    case 'cover':
      hit('title', spec.title, caps.title); hit('kicker', spec.kicker, caps.kicker)
      hit('subtitle', spec.subtitle, caps.subtitle); hit('foot', spec.foot, caps.foot)
      break
    case 'section':
      hit('title', spec.title, caps.title); hit('subtitle', spec.subtitle, caps.subtitle)
      break
    case 'two':
      hit('title', spec.title, caps.title)
      for (const [side, data] of [['left', spec.left], ['right', spec.right]]) {
        hit(`${side}.heading`, data.heading, caps.heading)
        data.bullets.slice(0, LIMITS.twoBullets).forEach((b, k) => hit(`${side}[${k}]`, b, caps.item))
      }
      if (spec.left.bullets.length > LIMITS.twoBullets || spec.right.bullets.length > LIMITS.twoBullets) {
        findings.push({ level: 'warn', kind: 'dropped', where: page.id, message: `每栏最多 ${LIMITS.twoBullets} 条，超出的条目不会显示` })
      }
      break
    case 'stat':
      hit('title', spec.title, caps.title); hit('note', spec.note, caps.note)
      spec.stats.slice(0, LIMITS.stats).forEach((st, k) => { hit(`stats[${k}].value`, st.value, caps.value); hit(`stats[${k}].label`, st.label, caps.label) })
      break
    case 'quote':
      hit('quote', spec.quote, caps.quote); hit('author', spec.author, caps.author)
      break
    case 'end':
      hit('title', spec.title, caps.title); hit('subtitle', spec.subtitle, caps.subtitle)
      break
    default: {
      hit('title', spec.title, caps.title)
      const list = spec.bullets || []
      list.slice(0, LIMITS.bullets).forEach((b, k) => {
        const t = typeof b === 'string' ? b : b.text
        hit(`bullets[${k}]`, t, caps.item)
        if (typeof b === 'object') hit(`bullets[${k}].detail`, b.detail, caps.detail)
      })
      if (list.length > LIMITS.bullets) {
        findings.push({ level: 'warn', kind: 'dropped', where: page.id, message: `bullets 最多 ${LIMITS.bullets} 条，第 ${LIMITS.bullets + 1} 条起被丢弃` })
      }
    }
  }
}

/**
 * @returns {{deck, pages, blockIds, findings, meta, stats}}
 *   deck      可直接喂给 deck 端口 / 导出器的 deck JSON
 *   blockIds  与 deck.slides 一一对应的稳定 id（稿件块 id，不是页号）
 *   findings  结构化问题清单；level=error 时不应把 deck 当作成品
 */
export function compileManuscript(src, options = {}) {
  const t0 = process.hrtime.bigint()
  const { meta, pages, findings } = parseManuscript(src)

  const specs = []
  for (const page of pages) {
    const spec = pageSpec(page, findings)
    checkTruncation(page, spec, findings)
    specs.push(spec)
  }
  if (specs.length > LIMITS.slides) {
    findings.push({ level: 'error', kind: 'too-many-slides', where: 'doc', message: `${specs.length} 页 > 上限 ${LIMITS.slides} 页，超出部分被丢弃` })
  }

  let deck = EMPTY_DECK
  if (specs.length) {
    try {
      /* frontmatter 的 background/accent 同样归一成 hex：'black' / '白色' 这类名字
         原样塞进 deck，编辑器不认（页面还是白底），审计也解析不了（深底分支不触发）。 */
      const metaColor = (key) => {
        const v = meta[key]
        if (!v) return undefined
        const hex = normalizeColor(v)
        if (!hex) {
          findings.push({
            level: 'warn', kind: 'bad-color', where: 'doc',
            message: `${key} 不是可识别的颜色：「${v}」，已回退到预设配色`,
          })
          return undefined
        }
        return hex
      }
      deck = buildDeck({
        title: meta.title, preset: meta.preset, slides: specs,
        background: metaColor('background'), accent: metaColor('accent'),
      })
    } catch (err) {
      /* 构建器对「数据不成立」是抛错的（图表 series 为空、公式 TeX 写错）。
       * 抛出去会变成 500，模型只看到一句英文栈；这里必须变成结构化 error，
       * 才符合「编译问题必报、且能指到某一页」的约定。 */
      findings.push({
        level: 'error', kind: 'build-failed', where: 'deck',
        message: `编译失败：${String((err && err.message) || err)}`,
      })
    }
  }

  const errors = findings.filter((f) => f.level === 'error')
  const warns = findings.filter((f) => f.level === 'warn')
  const info = findings.filter((f) => f.level === 'info')
  const t1 = process.hrtime.bigint()

  return {
    deck,
    pages,
    blockIds: pages.map((p) => p.id),
    meta,
    findings,
    ok: errors.length === 0,
    stats: {
      ms: Number(t1 - t0) / 1e6,
      slides: deck.slides.length,
      bytes: Buffer.byteLength(String(src ?? ''), 'utf8'),
      deckBytes: Buffer.byteLength(JSON.stringify(deck), 'utf8'),
      errors: errors.length,
      warns: warns.length,
      infos: info.length,
    },
  }
}

/** 单页编译（给"只改一页"的快路径用，语义与整稿编译一致）。 */
export function compilePageSrc(src, options = {}) {
  const r = compileManuscript(src, options)
  return r
}

export { buildDeck, buildSlide }
