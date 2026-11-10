/**
 * 稿件解析：结构化文字稿（.ms.md）→ 版式 spec 序列。
 *
 * 设计约束（长期性来自这几条，不是来自语法好看）：
 *  1. 只用 markdown 骨架（## / ### / - / | / >），模型写得稳、人读得懂、git 能 diff；
 *  2. 每页携带显式稳定 id（{#p1}），寻址不靠"第几页/第几个元素"——否则只是把
 *     element index 漂移换成了行号漂移，同一类 bug 换个皮肤；
 *  3. 版式可省略，但省略时必须**推断并上报**（不静默）。
 */

const PAGE_RE = /^##\s+(.*)$/
const COL_RE = /^###\s+(.*)$/
const SUB_RE = /^\s+[-*]\s+(.*)$/
const BULLET_RE = /^-\s+(.*)$/
const QUOTE_RE = /^>\s?(.*)$/
const AUTHOR_RE = /^[—–]\s*(.*)$/
const TABLE_RE = /^\|(.*)\|\s*$/
const FIELD_RE = /^([a-z][a-z_]*)\s*:\s*(.*)$/
const ATTR_RE = /\{([^}]*)\}\s*$/
const SEP_ROW_RE = /^[\s|:-]+$/

/** 允许出现在页内的字段行；不在表内的 key 会被上报而不是默默吃掉。 */
const FIELDS = new Set([
  'kicker', 'subtitle', 'foot', 'note', 'index', 'author', 'quote', 'title', 'layout', 'id',
  /* 视觉层也归稿件管：背景色、强调色、演讲者备注、图片。这样「画布上才能做的事」
   * 在稿件里都有写法，就不需要第二条写入口了。 */
  'background', 'accent', 'notes', 'image', 'caption',
])
const IMG_RE = /^!\[([^\]]*)\]\(([^)]+)\)\s*$/
/* 围栏块（图表 / 公式的数据体）与独立公式行：
 *   ```chart ...     ```          $$ E = mc^2 $$
 * 为什么要围栏：图表数据是多行的，靠字段行写不下；而坐标仍然不给。 */
const FENCE_RE = /^\s*```(\w*)\s*$/
const MATH_LINE_RE = /^\$\$(.+?)\$\$\s*$/
const FENCE_LANGS = new Set(['chart', 'table', 'formula', 'text'])
/* 值清洗：除了 trim，还要去掉**成对的外层引号**。
 * `background: "#000000"` 是模型/用户最自然的写法之一，引号留在值里会一路进到
 * deck 的 background.color（"\"#000000\""）——颜色解析失败、导出的底色失效，
 * 而且稿件的期望 deck 与画布永远不一致（inSync 永远 false）。 */
const clean = (s) => {
  let text = String(s == null ? '' : s).trim()
  if (text.length >= 2) {
    const first = text[0]
    if ((first === '"' || first === "'") && text[text.length - 1] === first) {
      text = text.slice(1, -1).trim()
    }
  }
  return text
}

function parseKV(text) {
  const out = {}
  for (const line of text.split('\n')) {
    const t = clean(line)
    if (!t || t.startsWith('#')) continue
    const i = t.indexOf(':')
    if (i < 0) continue
    out[clean(t.slice(0, i))] = clean(t.slice(i + 1))
  }
  return out
}

function parseAttrs(text) {
  const out = { attrs: {} }
  for (const tok of text.split(/\s+/).filter(Boolean)) {
    if (tok.startsWith('#')) out.id = tok.slice(1)
    else {
      const i = tok.indexOf('=')
      if (i > 0) out.attrs[clean(tok.slice(0, i))] = clean(tok.slice(i + 1))
    }
  }
  return out
}

const last = (arr) => (arr.length ? arr[arr.length - 1] : null)

/**
 * 推断版式：只做"结构上确定"的判断，宁可回落到 bullets，也不假装懂。
 * 任何推断都会生成 info 级 finding，让人知道这里是猜的。
 */
function inferLayout(page) {
  if (page.latex) return 'formula'
  if (page.fence && page.fence.lang === 'chart') return 'chart'
  if (page.table.length) return 'stat'
  if (page.groups.length >= 2) return 'two'
  if (page.quoteLines.length) return 'quote'
  return 'bullets'
}

function newPage(seq) {
  return {
    seq,
    id: '',
    title: '',
    layout: null,
    layoutFrom: 'implicit',
    attrs: {},
    fields: {},
    bullets: [],
    groups: [],
    table: [],
    quoteLines: [],
    authorHint: '',
    stray: [],
    fence: null,
    latex: '',
  }
}

function pushBullet(page, text) {
  const target = page.groups.length ? last(page.groups).bullets : page.bullets
  target.push({ text: clean(text), detail: '' })
}

function lastBullet(page) {
  if (page.groups.length) return last(last(page.groups).bullets)
  return last(page.bullets)
}

function parseTableRow(line) {
  const inner = line.replace(/^\|/, '').replace(/\|\s*$/, '')
  if (SEP_ROW_RE.test(inner)) return null
  return inner.split('|').map(clean)
}

export function parseManuscript(src) {
  const findings = []
  const text = String(src == null ? '' : src).replace(/\r\n?/g, '\n')

  let meta = {}
  let body = text
  const fm = text.match(/^---\n([\s\S]*?)\n---[ \t]*\n?/)
  if (fm) {
    meta = parseKV(fm[1])
    body = text.slice(fm[0].length)
  }
  for (const key of Object.keys(meta)) {
    if (!['title', 'preset', 'author', 'subtitle', 'background', 'accent'].includes(key)) {
      findings.push({ level: 'warn', kind: 'unknown-meta', where: key, message: `未知的文档字段「${key}」，已忽略` })
    }
  }

  const pages = []
  let page = null
  let fenceLang = null
  let fenceLines = []
  let mathOpen = false
  let mathLines = []

  const flush = () => {
    if (!page) return
    if (!page.layout) {
      page.layout = page.layoutFrom === 'attr' ? 'bullets' : inferLayout(page)
      page.layoutFrom = page.layoutFrom === 'attr' ? 'attr' : 'inferred'
      if (page.layoutFrom === 'inferred') {
        findings.push({
          level: 'info', kind: 'layout-inferred', where: page.id || `#${page.seq + 1}`,
          message: `未指定 layout，按内容形态推断为「${page.layout}」`,
        })
      }
    }
    // 结构不匹配：报出来，别让 `- ` 条目在 stat 页上凭空消失。
    if (page.layout === 'stat' && !page.table.length) {
      findings.push({ level: 'error', kind: 'layout-needs-table', where: page.id, message: 'stat 版式需要至少一行 | 数值 | 说明 | 表格' })
    }
    if (page.layout === 'two' && page.groups.length < 2) {
      findings.push({ level: 'error', kind: 'layout-needs-two-columns', where: page.id, message: 'two 版式需要两个 ### 分栏' })
    }
    if (page.layout === 'quote' && !page.quoteLines.length) {
      findings.push({ level: 'error', kind: 'layout-needs-quote', where: page.id, message: 'quote 版式需要 > 引用行' })
    }
    if (page.layout === 'table' && !page.table.length) {
      findings.push({ level: 'error', kind: 'layout-needs-table', where: page.id, message: 'table 版式需要 | 列 | 列 | 表格行（首行当表头）' })
    }
    if (page.layout === 'chart' && !(page.fence && page.fence.lang === 'chart')) {
      findings.push({ level: 'error', kind: 'layout-needs-chart', where: page.id, message: 'chart 版式需要一个 ```chart 围栏（type / labels / series）' })
    }
    if (page.layout === 'formula' && !page.latex) {
      findings.push({ level: 'error', kind: 'layout-needs-formula', where: page.id, message: 'formula 版式需要一行 $$ TeX $$ 公式' })
    }
    /* 围栏写了但版式没用到：报出来，别让数据凭空消失。 */
    if (page.fence && FENCE_LANGS.has(page.fence.lang) && page.fence.lang !== 'text'
      && !['chart', 'table', 'formula'].includes(page.layout)) {
      findings.push({
        level: 'warn', kind: 'fence-ignored', where: page.id,
        message: `这一页有 \`\`\`${page.fence.lang} 围栏，但 ${page.layout} 版式用不到它（chart / table / formula 版式才用）`,
      })
    }
    if (page.stray.length) {
      findings.push({
        level: 'warn', kind: 'stray-text', where: page.id,
        message: `有 ${page.stray.length} 行既不是字段也不是条目，未进入 deck：${page.stray[0].slice(0, 40)}`,
      })
    }
    pages.push(page)
    page = null
  }

  for (const rawLine of body.split('\n')) {
    const line = rawLine.replace(/\s+$/, '')

    /* 围栏未闭合时，里面的一切都是数据——包括以 ## 开头的行。 */
    if (fenceLang !== null) {
      const close = line.match(FENCE_RE)
      if (close && !close[1]) {
        if (page) {
          page.fence = { lang: fenceLang, text: fenceLines.join('\n') }
          if (!FENCE_LANGS.has(fenceLang)) {
            findings.push({ level: 'warn', kind: 'unknown-fence', where: page.id, message: `未知的围栏类型 \`\`\`${fenceLang}，内容已忽略` })
          }
        }
        fenceLang = null
        fenceLines = []
      } else {
        fenceLines.push(rawLine)
      }
      continue
    }
    if (mathOpen) {
      if (line.trim() === '$$') {
        if (page) page.latex = mathLines.join('\n').trim()
        mathOpen = false
        mathLines = []
      } else {
        mathLines.push(rawLine)
      }
      continue
    }

    const h2 = line.match(PAGE_RE)
    if (h2) {
      flush()
      page = newPage(pages.length)
      let rest = clean(h2[1])
      const am = rest.match(ATTR_RE)
      if (am) {
        const a = parseAttrs(am[1])
        page.id = a.id || ''
        page.attrs = a.attrs
        rest = clean(rest.slice(0, am.index))
        if (a.attrs.layout) {
          page.layout = a.attrs.layout
          page.layoutFrom = 'attr'
        }
        for (const k of Object.keys(a.attrs)) {
          if (k !== 'layout') {
            findings.push({ level: 'warn', kind: 'unknown-attr', where: page.id, message: `未知页属性「${k}」` })
          }
        }
      }
      page.title = rest
      if (!page.id) page.id = `p${page.seq + 1}`
      continue
    }
    if (!page) {
      if (clean(line)) {
        findings.push({ level: 'warn', kind: 'orphan-line', where: 'doc', message: `页面之前的内容被忽略：${clean(line).slice(0, 40)}` })
      }
      continue
    }

    const fenceOpen = line.match(FENCE_RE)
    if (fenceOpen) {
      fenceLang = fenceOpen[1] || 'text'
      fenceLines = []
      continue
    }
    if (line.trim() === '$$') {
      mathOpen = true
      mathLines = []
      continue
    }
    const mathLine = line.match(MATH_LINE_RE)
    if (mathLine) {
      page.latex = clean(mathLine[1])
      continue
    }

    if (line.startsWith('### ')) {
      const m = line.match(COL_RE)
      page.groups.push({ heading: clean(m[1]), bullets: [] })
      continue
    }
    const sub = line.match(SUB_RE)
    if (sub) {
      const b = lastBullet(page)
      if (b) b.detail = clean(sub[1])
      else page.stray.push(line)
      continue
    }
    const bul = line.match(BULLET_RE)
    if (bul) {
      pushBullet(page, bul[1])
      continue
    }
    if (TABLE_RE.test(line)) {
      const row = parseTableRow(line)
      if (row) page.table.push(row)
      continue
    }
    const q = line.match(QUOTE_RE)
    if (q) {
      page.quoteLines.push(clean(q[1]))
      continue
    }
    const au = line.match(AUTHOR_RE)
    if (au) {
      page.authorHint = clean(au[1])
      continue
    }
    const img = line.match(IMG_RE)
    if (img) {
      page.image = clean(img[2])
      page.imageAlt = clean(img[1])
      continue
    }
    if (!clean(line)) continue
    const f = line.match(FIELD_RE)
    if (f) {
      const key = f[1]
      if (!FIELDS.has(key)) {
        page.stray.push(line)
        continue
      }
      if (key === 'layout') {
        page.layout = clean(f[2])
        page.layoutFrom = 'attr'
        continue
      }
      if (key === 'id') {
        findings.push({ level: 'warn', kind: 'id-inline', where: page.id, message: 'id 应写在标题的 {#id} 里，字段 id 已忽略' })
        continue
      }
      page.fields[key] = clean(f[2])
      if (key === 'title') page.title = clean(f[2])
      continue
    }
    page.stray.push(line)
  }
  flush()

  if (!pages.length) {
    findings.push({ level: 'error', kind: 'empty', where: 'doc', message: '稿件里没有任何一页（需要 ## 标题）' })
  }
  return { meta, pages, findings }
}
