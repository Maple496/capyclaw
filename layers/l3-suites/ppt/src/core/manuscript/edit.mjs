/**
 * 稿件源文本的块级编辑。
 *
 * 设计约束：
 *  1. 寻址只用**块 id**（`{#p3}` 或按位置派生的 `p3`），不用行号、不用数组下标；
 *  2. 修改以「块」为最小单位：换一条要点 = 重写这一块，不是改 deck 里的某个元素；
 *  3. 只做块级重建，不解析语义——语义交给 compile.mjs，这样两边不会各自演化；
 *  4. 认不出的东西一律进 findings（不静默丢弃）。
 */

const PAGE_RE = /^##\s+/
const ATTR_RE = /\{([^}]*)\}\s*$/

function attrsOf(header) {
  const m = header.match(ATTR_RE)
  if (!m) return { id: '', attrs: {}, title: header.replace(/^##\s+/, '') }
  const attrs = {}
  let id = ''
  for (const tok of m[1].split(/\s+/).filter(Boolean)) {
    if (tok.startsWith('#')) id = tok.slice(1)
    else {
      const i = tok.indexOf('=')
      if (i > 0) attrs[tok.slice(0, i)] = tok.slice(i + 1)
    }
  }
  const title = header.slice(0, m.index).replace(/^##\s+/, '').trim()
  return { id, attrs, title }
}

/** 扫描块：返回带字符区间的块表（front = 第一块之前的全部文本，含 frontmatter）。 */
export function scanBlocks(src) {
  const text = String(src == null ? '' : src).replace(/\r\n?/g, '\n')
  const blocks = []
  let front = ''
  const re = /^##\s+.*$/gm
  const hits = []
  let m
  while ((m = re.exec(text))) {
    /* 只认行首的 ##：正则带 ^ 与 m 标志，已保证。 */
    hits.push({ start: m.index, end: m.index + m[0].length, header: m[0] })
  }
  if (!hits.length) return { text, front: text, blocks: [] }
  front = text.slice(0, hits[0].start)
  hits.forEach((h, i) => {
    const start = h.start
    const end = i + 1 < hits.length ? hits[i + 1].start : text.length
    const raw = text.slice(start, end)
    const nl = raw.indexOf('\n')
    const body = nl < 0 ? '' : raw.slice(nl + 1)
    const a = attrsOf(h.header)
    blocks.push({
      index: i,
      start,
      end,
      header: h.header,
      title: a.title,
      id: a.id || `p${i + 1}`,
      attrs: a.attrs,
      body: body.replace(/\s+$/, ''),
    })
  })
  return { text, front, blocks }
}

const blockText = (b) => {
  const head = b.header
  const body = String(b.body || '').trim()
  return body ? `${head}\n${body}` : head
}

function rebuild(front, blocks) {
  const head = String(front || '')
  const joined = blocks.map(blockText).join('\n\n')
  const gap = head && !head.endsWith('\n\n') ? '\n' : ''
  return `${head}${gap}${joined}\n`
}

function headerFor({ title, id, attrs, layout }) {
  const a = { ...(attrs || {}) }
  if (layout) a.layout = layout
  const tokens = []
  if (id) tokens.push(`#${id}`)
  for (const k of Object.keys(a)) tokens.push(`${k}=${a[k]}`)
  const tail = tokens.length ? ` {${tokens.join(' ')}}` : ''
  return `## ${String(title || '').trim()}${tail}`
}

/**
 * 块寻址：除了块 id，也接受 `#p3`、纯序号 `3`、以及标题（或其唯一前缀）。
 * 允许这些写法是为了省掉「先读一遍块表」那一次往返——用户说「删第 7 页」时，
 * 模型不必先 ppt_outline 拿到 id 才能动手。歧义时明确拒绝并列出候选，不猜。
 *
 * 近形 id（2026-11-27 补）：块 id 是零填充的 `p01`，模型常写成 `p1`。那不是猜
 * 意图——同一份稿子里 `p1` 只可能指 `p01`，没有第二种读法。以前这种只差一个前导
 * 零的写法会被拒，实测（session-7fa2abbc）白白多花一步、还把 18 个块 id 全回吐进
 * 上下文。这里按「前缀相同 + 数字相同」归一化，仍然只认唯一命中，多个候选一律不猜。
 */
function resolveRef(blocks, ref) {
  const r = String(ref == null ? '' : ref).trim().replace(/^#/, '')
  if (!r) return { i: -1, how: 'empty' }
  let i = blocks.findIndex((b) => b.id === r)
  if (i >= 0) return { i, how: 'id' }
  if (/^\d+$/.test(r)) {
    const want = `p${Number(r)}`
    i = blocks.findIndex((b) => b.id === want)
    if (i >= 0) return { i, how: 'index' }
  }
  /* 近形：`p1` ↔ `p01`。前缀与数值都相同才算，且必须唯一命中。 */
  const near = /^([A-Za-z_]+)(\d+)$/.exec(r)
  if (near) {
    const prefix = near[1].toLowerCase()
    const num = Number(near[2])
    const hits = []
    blocks.forEach((b, j) => {
      const m = /^([A-Za-z_]+)(\d+)$/.exec(String(b.id || ''))
      if (m && m[1].toLowerCase() === prefix && Number(m[2]) === num) hits.push(j)
    })
    if (hits.length === 1) return { i: hits[0], how: 'id-near' }
    /* 同时存在 p1 与 p01（或 P1）→ 归一后有两个候选：不挑，报歧义让人用完整 id。 */
    if (hits.length > 1) {
      return { i: -1, how: 'ambiguous', candidates: hits.map((j) => `${blocks[j].id}「${blocks[j].title}」`) }
    }
  }
  i = blocks.findIndex((b) => b.title === r)
  if (i >= 0) return { i, how: 'title' }
  const hits = []
  blocks.forEach((b, j) => { if (b.title.startsWith(r)) hits.push({ b, j }) })
  if (hits.length === 1) return { i: hits[0].j, how: 'title-prefix' }
  if (hits.length > 1) return { i: -1, how: 'ambiguous', candidates: hits.map((h) => `${h.b.id}「${h.b.title}」`) }
  return { i: -1, how: 'none' }
}

/**
 * 应用块级操作。ops 顺序执行；单条失败不中断（全部报出来，让人一次修完）。
 * op 形式：
 *   { op:'replace', id, title?, text? }   改标题 / 换正文（正文不含 `## ` 行）
 *   { op:'remove', id }
 *   { op:'insert', title, text?, id?, layout?, after?, before? }
 *   { op:'move', id, after? , before? }
 */
export function applyBlockOps(src, ops) {
  const scan = scanBlocks(src)
  let blocks = scan.blocks.map((b) => ({ ...b }))
  const findings = []
  const applied = []

  const find = (ref) => resolveRef(blocks, ref)
  const fail = (kind, where, message) => findings.push({ level: 'error', kind, where, message })
  const notFound = (ref, verb) => {
    const r = find(ref)
    if (r.how === 'ambiguous') {
      fail('edit-ambiguous', String(ref), `「${ref}」匹配到多块（${r.candidates.join('、')}），${verb}被拒绝；请改用块 id`)
      return
    }
    const ids = blocks.map((b) => b.id).join(', ')
    fail('edit-block-not-found', String(ref || '?'), `找不到块「${ref}」，没有${verb}；现有块：${ids}`)
  }

  for (const op of Array.isArray(ops) ? ops : []) {
    const kind = String(op && op.op || '')
    const id = op && op.id != null ? String(op.id) : ''
    const hit = id ? find(id) : { i: -1 }
    const i = hit.i

    /** 锚点：找不到/有歧义时返回 -1 并记一条 error（调用方据此放弃这一条）。 */
    const anchor = (ref, verb) => {
      const r = find(ref)
      if (r.i >= 0) return r.i
      if (r.how === 'ambiguous') {
        fail('edit-ambiguous', String(ref), `锚点「${ref}」匹配到多块（${r.candidates.join('、')}），${verb}被拒绝`)
      } else {
        const ids = blocks.map((b) => b.id).join(', ')
        fail('edit-block-not-found', String(ref), `锚点「${ref}」不存在，${verb}被拒绝；现有块：${ids}`)
      }
      return -1
    }

    if (kind === 'replace') {
      if (i < 0) { notFound(id, '改动'); continue }
      const b = blocks[i]
      const next = { ...b }
      if (op.title != null || op.layout != null) {
        const a = attrsOf(b.header)
        const attrs = { ...a.attrs }
        /* 换版式也是块级操作：改的是这一块的头，不是 deck 里的元素。 */
        if (op.layout != null) attrs.layout = String(op.layout)
        next.header = headerFor({ title: op.title != null ? op.title : a.title, id: a.id, attrs })
        if (op.title != null) next.title = String(op.title).trim()
      }
      if (op.text != null) next.body = String(op.text).trim()
      blocks[i] = next
      const what = [op.title != null ? '标题' : '', op.text != null ? '正文' : '', op.layout != null ? '版式' : ''].filter(Boolean).join('+')
      applied.push({ op: kind, id: b.id, message: `已替换块「${b.id}」${what}` })
      continue
    }

    if (kind === 'remove') {
      if (i < 0) { notFound(id, '删除'); continue }
      const gone = blocks[i]
      blocks.splice(i, 1)
      applied.push({ op: kind, id: gone.id, message: `已删除块「${gone.id}」` })
      continue
    }

    if (kind === 'insert') {
      const newId = op.id ? String(op.id) : ''
      if (newId && find(newId).i >= 0) { fail('edit-duplicate-id', newId, `块 id「${newId}」已存在，插入被拒绝`); continue }
      const header = headerFor({ title: op.title, id: newId, layout: op.layout })
      const ni = { index: -1, start: -1, end: -1, header, title: String(op.title || '').trim(), id: newId || '(待生成)', attrs: {}, body: String(op.text || '').trim() }
      let at = blocks.length
      if (op.after) {
        const j = anchor(String(op.after), '插入')
        if (j < 0) continue
        at = j + 1
      } else if (op.before) {
        const j = anchor(String(op.before), '插入')
        if (j < 0) continue
        at = j
      }
      blocks.splice(at, 0, ni)
      applied.push({ op: kind, id: newId || '(待生成)', message: `已在第 ${at + 1} 位插入「${ni.title}」` })
      continue
    }

    if (kind === 'move') {
      if (i < 0) { notFound(id, '移动'); continue }
      const moved = blocks[i]
      const [b] = blocks.splice(i, 1)
      let at = blocks.length
      if (op.after) {
        const j = anchor(String(op.after), '移动')
        if (j < 0) { blocks.splice(i, 0, b); continue }
        at = j + 1
      } else if (op.before) {
        const j = anchor(String(op.before), '移动')
        if (j < 0) { blocks.splice(i, 0, b); continue }
        at = j
      }
      blocks.splice(at, 0, b)
      applied.push({ op: kind, id: moved.id, message: `已把「${moved.id}」移到第 ${at + 1} 位` })
      continue
    }

    fail('edit-unknown-op', kind || '?', `不认识的编辑操作「${kind}」，支持 replace / remove / insert / move`)
  }

  /* 位置派生 id（p1/p2…）在增删后会变，这里统一把「显式 id」补上，
   * 避免下一次编辑的寻址漂移。 */
  if (findings.length === 0) {
    blocks = blocks.map((b, i) => {
      const explicit = /#\s*[\w-]+/.test(b.header)
      if (explicit) return b
      const a = attrsOf(b.header)
      return { ...b, header: headerFor({ title: a.title, id: `p${i + 1}`, attrs: a.attrs }), id: `p${i + 1}` }
    })
  }

  const nextSrc = findings.length ? String(src == null ? '' : src) : rebuild(scan.front, blocks)
  return { src: nextSrc, applied, findings, changed: !findings.length && nextSrc !== String(src == null ? '' : src) }
}
