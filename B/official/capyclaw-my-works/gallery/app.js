// 我的作品 · 页面逻辑
// 数据来自 /my-works/api/catalog；作品文件由 /my-works/works/<id>/<file> 提供。
// 页面只做展示与筛选，登记走对话里的 my_works_add 工具。
const $ = (sel) => document.querySelector(sel)

const state = {
  lang: /^en\b/i.test(navigator.language) ? 'en' : 'zh',
  q: '',
  filter: 'all',
  works: [],
  viewer: null,
}

const I18N = {
  zh: {
    eyebrow: '我的作品',
    title: '我的作品',
    lede: '点卡片打开作品；「做同款」在新对话里按这份作品的主题和版式做一份新内容。连载按专栏归在一起。',
    search: '搜索标题、专栏、主题',
    all: '全部',
    emptyLead: '还没有作品。做完一份作品后，在对话里说',
    emptyTail: '「把 <文件路径> 登记进我的作品」，它就会出现在这里。以前做的也可以这样登记。',
    noMatch: '没有匹配的作品。换个关键词或筛选条件试试。',
    next: '做同款',
    remove: '移出作品库（不删文件）',
    removed: '已移出作品库',
    removeAsk: (title) => `把《${title}》从作品库移出？只删登记，不会删文件。`,
    missing: '文件已不在原位置',
    theme: '主题',
    other: '其他作品',
    columnLabel: '专栏',
    unfiled: '未归专栏',
    issues: (n) => `${n} 期`,
    images: (n) => `${n} 张`,
    newTab: '在新标签打开',
    full: '全屏',
    close: '关闭',
    loadFail: '作品库读取失败，刷新页面再试。',
    noPreview: '这份作品没法在页面里预览，用「在新标签打开」查看。',
    categories: { page: '网页', ppt: 'PPT', card: '卡片', image: '图片', doc: '文档', other: '其他' },
  },
  en: {
    eyebrow: 'WORKS',
    title: 'My Works',
    lede: 'Click a card to open it. “Make one like this” starts a new conversation with the same theme and layout. Series stay grouped by column.',
    search: 'Search title, column, theme',
    all: 'All',
    emptyLead: 'No works yet. When a piece is done, say',
    emptyTail: '“add <file path> to My Works” in the conversation; earlier pieces can be added the same way.',
    noMatch: 'No matching works. Try another keyword or filter.',
    next: 'Make one like this',
    remove: 'Remove from library (keeps the file)',
    removed: 'Removed from library',
    removeAsk: (title) => `Remove “${title}” from the library? Only the entry is removed, files stay on disk.`,
    missing: 'File is no longer at its original path',
    theme: 'Theme',
    other: 'Other works',
    columnLabel: 'Series',
    unfiled: 'Unfiled',
    issues: (n) => `${n} issue${n > 1 ? 's' : ''}`,
    images: (n) => `${n} image${n > 1 ? 's' : ''}`,
    newTab: 'Open in new tab',
    full: 'Fullscreen',
    close: 'Close',
    loadFail: 'Could not load the library. Refresh and try again.',
    noPreview: 'This file cannot be previewed here. Use “Open in new tab”.',
    categories: { page: 'Page', ppt: 'Deck', card: 'Cards', image: 'Image', doc: 'Document', other: 'File' },
  },
}

const t = () => I18N[state.lang] || I18N.zh

const esc = (v) =>
  String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const date = (iso) => {
  try {
    return new Intl.DateTimeFormat(state.lang === 'en' ? 'en-US' : 'zh-CN', { year: 'numeric', month: 'short', day: 'numeric' }).format(
      new Date(iso),
    )
  } catch {
    return ''
  }
}

// ---------- 主题 ----------
function applyScheme(scheme) {
  document.documentElement.dataset.scheme = scheme === 'light' ? 'light' : 'dark'
}

applyScheme(matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')

// ---------- 文案 ----------
function applyLang() {
  const dict = t()
  document.documentElement.lang = state.lang === 'en' ? 'en' : 'zh-CN'
  $('#eyebrow').textContent = dict.eyebrow
  $('#title').textContent = dict.title
  $('#lede').textContent = dict.lede
  $('#q').placeholder = dict.search
}

// ---------- 数据 ----------
async function load() {
  try {
    const res = await fetch('api/catalog', { headers: { accept: 'application/json' } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json()
    state.works = Array.isArray(data.works) ? data.works : []
    render()
  } catch (err) {
    console.error('[my-works] catalog', err)
    $('#content').innerHTML = `<div class="empty"><p>${esc(t().loadFail)}</p></div>`
  }
}

const categories = (works) => {
  const order = ['page', 'ppt', 'card', 'image', 'doc', 'other']
  const counts = new Map()
  for (const w of works) counts.set(w.category || 'other', (counts.get(w.category || 'other') || 0) + 1)
  return order.filter((k) => counts.get(k)).map((k) => ({ key: k, count: counts.get(k) }))
}

function filtered() {
  const q = state.q.trim().toLowerCase()
  return state.works.filter((w) => {
    if (state.filter !== 'all' && w.category !== state.filter) return false
    if (!q) return true
    return [w.title, w.column, w.theme, w.skill, w.note, w.kind, w.category]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(q)
  })
}

// ---------- 渲染 ----------
function render() {
  applyLang()
  renderFilter()
  const works = state.works
  const content = $('#content')

  if (!works.length) {
    content.innerHTML = `<div class="empty"><p>${esc(t().emptyLead)}</p><p>${esc(t().emptyTail)}</p></div>`
    return
  }

  const shown = filtered()
  if (!shown.length) {
    content.innerHTML = `<div class="empty small"><p>${esc(t().noMatch)}</p></div>`
    return
  }

  const grouped = new Map()
  const loose = []
  for (const w of shown) {
    if (w.column) {
      if (!grouped.has(w.column)) grouped.set(w.column, [])
      grouped.get(w.column).push(w)
    } else loose.push(w)
  }

  let html = ''
  for (const [name, list] of grouped) {
    html += groupHtml(name, list, t().issues(list.length), t().columnLabel)
  }
  if (loose.length) {
    html += grouped.size ? groupHtml(t().other, loose, String(loose.length), t().unfiled) : gridHtml(loose)
  }
  content.innerHTML = html
  mountPreviews(content)
}

function renderFilter() {
  const dict = t()
  const list = categories(state.works)
  const total = state.works.length
  if (state.filter !== 'all' && !list.some((c) => c.key === state.filter)) state.filter = 'all'
  const current = state.filter === 'all' ? { label: dict.all, count: total } : { label: dict.categories[state.filter], count: list.find((c) => c.key === state.filter)?.count || 0 }
  $('#filterLabel').textContent = `${current.label} (${current.count})`

  const menu = $('#filterMenu')
  const items = [{ key: 'all', label: dict.all, count: total }, ...list.map((c) => ({ key: c.key, label: dict.categories[c.key], count: c.count }))]
  menu.innerHTML = items
    .map(
      (item) =>
        `<button type="button" role="option" data-filter="${esc(item.key)}" aria-selected="${item.key === state.filter}"><span>${esc(item.label)}</span><span class="num">${item.count}</span></button>`,
    )
    .join('')
}

function groupHtml(name, list, count, mono) {
  return `<section class="group">
    <div class="group-head"><span class="mono">${esc(mono)}</span><h2>${esc(name)}</h2><span class="count">${esc(count)}</span></div>
    ${gridHtml(list)}
  </section>`
}

function gridHtml(list) {
  return `<div class="grid">${list.map(cardHtml).join('')}</div>`
}

// 装了统一入口网关时 catalog 会带 gatewayUrl，优先用它：地址里没有端口、也没有
// /my-works 插件前缀，和会话产物是同一种形状。没装网关就退回老地址。
function workHref(w) {
  return w.gatewayUrl || w.url
}

function thumbHtml(w) {
  if (w.missing) return `<div class="thumb missing">${esc(t().missing)}</div>`
  if (w.kind === 'image') {
    const imgs = (w.files && w.files.length ? w.files : [w.url]).slice(0, 3)
    if (imgs.length === 1) return `<div class="thumb"><img src="${esc(imgs[0])}" alt="" loading="lazy"></div>`
    return `<div class="thumb stack">${imgs.map((f) => `<img src="${esc(f)}" alt="" loading="lazy">`).join('')}</div>`
  }
  if (w.kind === 'html') return `<div class="thumb" data-live="${esc(workHref(w))}"></div>`
  if (w.kind === 'pdf') return `<div class="thumb plain">PDF</div>`
  return `<div class="thumb plain">${esc((w.entry.split('.').pop() || 'FILE').toUpperCase())}</div>`
}

function cardHtml(w) {
  const dict = t()
  const kicker = [
    dict.categories[w.category] || dict.categories.other,
    w.column ? esc(w.column) : '',
    w.files && w.files.length > 1 ? dict.images(w.files.length) : '',
  ]
    .filter(Boolean)
    .join('<span class="sep">·</span>')

  const open = w.missing
    ? `<div class="work-open">${thumbHtml(w)}</div>`
    : `<a class="work-open" href="${esc(workHref(w))}" target="_blank" rel="noopener" data-open="${esc(w.id)}" title="${esc(w.title)}">${thumbHtml(w)}</a>`

  return `<article class="work" data-id="${esc(w.id)}">
    ${open}
    <div class="work-body">
      <div class="work-kicker mono">${kicker}</div>
      <div class="work-title">${esc(w.title)}</div>
      ${w.theme ? `<div class="work-tags">${esc(dict.theme)} · ${esc(w.theme)}</div>` : ''}
    </div>
    <div class="work-foot">
      <span class="date">${esc(date(w.updatedAt))}</span>
      <button class="mini" type="button" data-next="${esc(w.id)}">${esc(dict.next)}</button>
      <button class="icon-btn" type="button" data-remove="${esc(w.id)}" title="${esc(dict.remove)}" aria-label="${esc(dict.remove)}">×</button>
    </div>
  </article>`
}

// 卡片里的网页预览：用 4 倍视口再缩到 1/4，任何卡片宽度都能完整露出第一屏
let previewObserver = null
function mountPreviews(root) {
  const nodes = root.querySelectorAll('[data-live]')
  // render() 每次搜索键击都重建 innerHTML：先断开上一个 observer，否则旧 observer
  // 一直持有已 detach 的节点，随渲染次数累积泄漏。
  if (previewObserver) { previewObserver.disconnect(); previewObserver = null }
  if (!nodes.length) return
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const el = entry.target
        observer.unobserve(el)
        if (el.querySelector('iframe')) continue
        const frame = document.createElement('iframe')
        frame.src = el.dataset.live
        frame.loading = 'lazy'
        frame.tabIndex = -1
        frame.setAttribute('aria-hidden', 'true')
        el.appendChild(frame)
      }
    },
    { rootMargin: '240px' },
  )
  nodes.forEach((el) => observer.observe(el))
  previewObserver = observer
}

// ---------- 查看层 ----------
function openViewer(id) {
  const w = state.works.find((x) => x.id === id)
  if (!w) return
  closeFilter()
  const dict = t()
  state.viewer = w
  $('#viewerTitle').textContent = w.title
  const body = $('#viewerBody')
  body.className = 'viewer-body'

  if (!w.missing && (w.kind === 'html' || w.kind === 'pdf')) {
    body.innerHTML = `<iframe src="${esc(workHref(w))}" title="${esc(w.title)}" allow="fullscreen"></iframe>`
  } else if (!w.missing && w.kind === 'image') {
    body.classList.add('images')
    body.innerHTML = (w.files && w.files.length ? w.files : [w.url]).map((f) => `<img src="${esc(f)}" alt="">`).join('')
  } else {
    body.innerHTML = `<div class="note">${esc(w.missing ? dict.missing : dict.noPreview)}</div>`
  }

  $('#viewerNext').style.display = w.missing ? 'none' : ''
  $('#viewerNewTab').style.display = w.missing ? 'none' : ''
  $('#viewer').hidden = false
  document.body.style.overflow = 'hidden'
}

function closeViewer() {
  $('#viewer').hidden = true
  $('#viewerBody').innerHTML = ''
  state.viewer = null
  document.body.style.overflow = ''
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
  else document.documentElement.requestFullscreen().catch(() => {})
}

// ---------- 做同款 ----------
function nextPrompt(w) {
  const skill = w.skill ? `用 ${w.skill} ` : '按这份作品的版式'
  const lines = [`${skill}做一份和《${w.title}》同主题、同版式的新内容。`]
  if (w.column) lines.push(`这是专栏「${w.column}」的新一期。`)
  if (w.theme) lines.push(`主题：${w.theme}。`)
  if (w.note) lines.push(`参考备注：${w.note}`)
  if (w.path) lines.push(`参考作品文件：${w.path}`)
  return lines.join('\n')
}

function makeNext(id) {
  const w = state.works.find((x) => x.id === id)
  if (!w) return
  parent.postMessage({ type: 'my-works:start', prompt: nextPrompt(w) }, location.origin)
}

// ---------- 移出作品库 ----------
async function remove(id) {
  const w = state.works.find((x) => x.id === id)
  if (!w) return
  if (!confirm(t().removeAsk(w.title))) return
  try {
    const res = await fetch('api/remove', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    const data = await res.json()
    if (!data.ok) throw new Error('not found')
    state.works = state.works.filter((x) => x.id !== id)
    if (state.viewer && state.viewer.id === id) closeViewer()
    render()
    toast(t().removed)
  } catch (err) {
    console.error('[my-works] remove', err)
  }
}

let toastTimer = 0
function toast(message) {
  const el = $('#toast')
  el.textContent = message
  el.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200)
}

// ---------- 事件 ----------
$('#q').addEventListener('input', (e) => {
  state.q = e.target.value
  render()
})

$('#filterBtn').addEventListener('click', () => {
  const menu = $('#filterMenu')
  const open = menu.hidden
  menu.hidden = !open
  $('#filterBtn').setAttribute('aria-expanded', String(open))
})

function closeFilter() {
  const menu = $('#filterMenu')
  if (menu.hidden) return
  menu.hidden = true
  $('#filterBtn').setAttribute('aria-expanded', 'false')
}

document.addEventListener('click', (e) => {
  if (!$('#filterMenu').hidden && !e.target.closest('.filter')) closeFilter()
})

$('#q').addEventListener('focus', closeFilter)

$('#filterMenu').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-filter]')
  if (!btn) return
  state.filter = btn.dataset.filter
  $('#filterMenu').hidden = true
  $('#filterBtn').setAttribute('aria-expanded', 'false')
  render()
})

$('#content').addEventListener('click', (e) => {
  const open = e.target.closest('[data-open]')
  if (open && !e.metaKey && !e.ctrlKey) {
    e.preventDefault()
    openViewer(open.dataset.open)
    return
  }
  const next = e.target.closest('[data-next]')
  if (next) return makeNext(next.dataset.next)
  const del = e.target.closest('[data-remove]')
  if (del) void remove(del.dataset.remove)
})

$('#viewerClose').addEventListener('click', closeViewer)
$('#viewerFull').addEventListener('click', toggleFullscreen)
$('#viewerNext').addEventListener('click', () => state.viewer && makeNext(state.viewer.id))
$('#viewerNewTab').addEventListener('click', () => state.viewer && window.open(workHref(state.viewer), '_blank', 'noopener'))

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return
  if (!$('#viewer').hidden) return closeViewer()
  if (!$('#filterMenu').hidden) {
    $('#filterMenu').hidden = true
    $('#filterBtn').setAttribute('aria-expanded', 'false')
  }
})

// 父窗口（lib/client.js）推来的主题 / 语言
addEventListener('message', (e) => {
  if (e.origin !== location.origin) return
  const m = e.data
  if (!m) return
  if (m.type === 'my-works:scheme') applyScheme(m.scheme)
  else if (m.type === 'my-works:locale' && (m.lang === 'zh' || m.lang === 'en')) {
    state.lang = m.lang
    render()
  }
})

// 地址参数优先（首帧语言 / 明暗）
const params = new URLSearchParams(location.search)
if (params.get('lang') === 'en') state.lang = 'en'
if (params.get('scheme')) applyScheme(params.get('scheme'))

applyLang()
load()

