/**
 * 稿件面板：编辑器左侧的文字稿，右侧是它编译出来的 deck。
 *
 * 为什么面板直接读写 /ms，而不是走 MCP：
 *  - 面板是人用的，和 AI 用的是同一条路（同一个端点、同一套拒绝语义），
 *    这样「人改稿」和「AI 改稿」不会各自漂移出一套规则；
 *  - 编译不过时服务端一个字都不写，所以自动保存是安全的：
 *    打到一半的稿子只会得到 findings，不会把 deck 弄坏。
 *
 * 面板只做三件事：载入、编辑后防抖保存、显示 findings（含 deck-rebased 警告）。
 */
const CSS_ID = 'ms-panel-style'

const STYLE = `
#ms-panel {
  flex: 0 0 380px; width: 380px; min-width: 0; display: flex; flex-direction: column;
  border-right: 1px solid #e5e7eb; background: #fbfbfd; font: 12px/1.55 "Segoe UI", "Microsoft YaHei", sans-serif;
  color: #1f2937; transition: width .18s ease, flex-basis .18s ease;
}
body[data-ms-panel="off"] #ms-panel { flex-basis: 0; width: 0; border-right: 0; overflow: hidden; }
#ms-panel .ms-head {
  height: 36px; flex: 0 0 36px; display: flex; align-items: center; gap: 8px;
  padding: 0 10px; border-bottom: 1px solid #eceef2; background: #fff;
}
#ms-panel .ms-title { font-weight: 600; font-size: 12px; letter-spacing: .2px; }
#ms-panel .ms-state { margin-left: auto; font-size: 11px; color: #6b7280; white-space: nowrap; }
#ms-panel .ms-state[data-kind="ok"] { color: #15803d; }
#ms-panel .ms-state[data-kind="warn"] { color: #b45309; }
#ms-panel .ms-state[data-kind="error"] { color: #b91c1c; }
#ms-panel .ms-body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
#ms-panel textarea {
  flex: 1; min-height: 0; width: 100%; resize: none; border: 0; outline: none;
  padding: 10px 12px; background: transparent; color: #111827;
  font: 12px/1.7 ui-monospace, "Cascadia Mono", Consolas, "Microsoft YaHei", monospace;
  tab-size: 2;
}
#ms-panel textarea::selection { background: #dbeafe; }
#ms-panel .ms-foot {
  flex: 0 0 auto; max-height: 46%; overflow: auto; border-top: 1px solid #eceef2;
  background: #fff; padding: 8px 10px 10px;
}
#ms-panel .ms-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
#ms-panel .ms-chip {
  font-size: 11px; padding: 1px 7px; border-radius: 999px; background: #f1f5f9; color: #475569;
  white-space: nowrap;
}
#ms-panel .ms-chip[data-kind="warn"] { background: #fef3c7; color: #92400e; }
#ms-panel .ms-chip[data-kind="error"] { background: #fee2e2; color: #991b1b; }
#ms-panel .ms-item {
  display: flex; gap: 6px; padding: 4px 6px; border-radius: 6px; cursor: pointer;
  align-items: flex-start;
}
#ms-panel .ms-item:hover { background: #f8fafc; }
#ms-panel .ms-lv { flex: 0 0 auto; font-size: 10px; font-weight: 700; border-radius: 4px; padding: 0 4px; }
#ms-panel .ms-lv[data-lv="error"] { background: #fee2e2; color: #991b1b; }
#ms-panel .ms-lv[data-lv="warn"] { background: #fef3c7; color: #92400e; }
#ms-panel .ms-lv[data-lv="info"] { background: #e0f2fe; color: #075985; }
#ms-panel .ms-txt { color: #374151; word-break: break-word; }
#ms-panel .ms-where { color: #9ca3af; }
#ms-panel .ms-banner {
  margin-bottom: 8px; padding: 7px 9px; border-radius: 8px; background: #fff7ed;
  border: 1px solid #fed7aa; color: #9a3412; font-size: 11.5px; line-height: 1.5;
}
#ms-panel .ms-banner button {
  margin-top: 6px; height: 24px; padding: 0 9px; border-radius: 6px; border: 1px solid #ea580c;
  background: #ea580c; color: #fff; font: inherit; cursor: pointer;
}
#ms-panel .ms-hint { color: #9ca3af; font-size: 11.5px; }
#ms-panel .ms-empty { color: #9ca3af; font-size: 11.5px; padding: 2px 4px; }
/* 黑白两态：跟内核设置的 html[data-theme] 走，色板与内核暗色一致。
   收起钮/顶栏开关是行内样式，只能 !important 盖。 */
html[data-theme="dark"] #ms-panel { background: #252930; border-right-color: #3a4046; color: #dcdde1; }
html[data-theme="dark"] #ms-panel .ms-head { background: #2a2f36; border-bottom-color: #3a4046; }
html[data-theme="dark"] #ms-panel .ms-head button { background: #2a2f36 !important; border-color: #3a4046 !important; color: #dcdde1 !important; }
html[data-theme="dark"] .wb-bar button[data-act="ms-toggle"] { background: #2a2f36 !important; border-color: #3a4046 !important; color: #dcdde1 !important; }
html[data-theme="dark"] #ms-panel .ms-state { color: #9aa0a8; }
html[data-theme="dark"] #ms-panel .ms-state[data-kind="ok"] { color: #4ade80; }
html[data-theme="dark"] #ms-panel .ms-state[data-kind="warn"] { color: #fbbf24; }
html[data-theme="dark"] #ms-panel .ms-state[data-kind="error"] { color: #f87171; }
html[data-theme="dark"] #ms-panel textarea { color: #dcdde1; }
html[data-theme="dark"] #ms-panel textarea::placeholder { color: #7c828a; }
html[data-theme="dark"] #ms-panel textarea::selection { background: #3b4a63; }
html[data-theme="dark"] #ms-panel .ms-foot { background: #2a2f36; border-top-color: #3a4046; }
html[data-theme="dark"] #ms-panel .ms-chip { background: #3a4046; color: #c3c7cd; }
html[data-theme="dark"] #ms-panel .ms-chip[data-kind="warn"] { background: #4a3a12; color: #fcd34d; }
html[data-theme="dark"] #ms-panel .ms-chip[data-kind="error"] { background: #4a1d1d; color: #fca5a5; }
html[data-theme="dark"] #ms-panel .ms-item:hover { background: #2e3339; }
html[data-theme="dark"] #ms-panel .ms-lv[data-lv="error"] { background: #4a1d1d; color: #fca5a5; }
html[data-theme="dark"] #ms-panel .ms-lv[data-lv="warn"] { background: #4a3a12; color: #fcd34d; }
html[data-theme="dark"] #ms-panel .ms-lv[data-lv="info"] { background: #173a52; color: #7dd3fc; }
html[data-theme="dark"] #ms-panel .ms-txt { color: #dcdde1; }
html[data-theme="dark"] #ms-panel .ms-where { color: #7c828a; }
html[data-theme="dark"] #ms-panel .ms-banner { background: #3a2a1a; border-color: #7c4a1e; color: #fdba74; }
html[data-theme="dark"] #ms-panel .ms-hint, html[data-theme="dark"] #ms-panel .ms-empty { color: #7c828a; }
`

export function createManuscriptPanel({ apiBase, note = () => {} }) {
  /* 端点与 MCP 完全一致：/ms 就是「稿件」这一个资源。
   * let 而非 const：就地换会话时 setApiBase 改端点，不重建面板 DOM。 */
  let endpoint = apiBase + '/ms'
  let blocks = []
  let dirty = false
  let inflight = false
  let timer = 0
  let lastSource = ''

  const el = {}

  function h(tag, props = {}, children = []) {
    const node = document.createElement(tag)
    for (const [k, v] of Object.entries(props)) {
      if (k === 'style') node.setAttribute('style', v)
      else if (k === 'text') node.textContent = v
      else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v)
      else node.setAttribute(k, v)
    }
    for (const c of [].concat(children)) if (c) node.appendChild(c)
    return node
  }

  function ensureStyle() {
    if (document.getElementById(CSS_ID)) return
    document.head.appendChild(h('style', { id: CSS_ID, text: STYLE }))
  }

  function setState(text, kind = '') {
    el.state.textContent = text
    el.state.dataset.kind = kind
  }

  function chip(text, kind = '') {
    return h('span', { class: 'ms-chip', 'data-kind': kind, text })
  }

  function renderFindings(findings = [], stats = {}) {
    el.foot.innerHTML = ''
    const chips = []
    if (stats.slides != null) chips.push(chip(`${stats.slides} 页`))
    if (stats.ms != null) chips.push(chip(`编译 ${stats.ms} ms`))
    if (stats.chars != null) chips.push(chip(`${stats.chars} 字`))
    const errs = findings.filter((f) => f.level === 'error').length
    const warns = findings.filter((f) => f.level === 'warn').length
    if (errs) chips.push(chip(`${errs} 个错误`, 'error'))
    if (warns) chips.push(chip(`${warns} 个提示`, 'warn'))
    if (!errs && !warns) chips.push(chip('无问题'))
    el.chips.innerHTML = ''
    for (const c of chips) el.chips.appendChild(c)

    if (!findings.length) {
      el.foot.appendChild(h('div', { class: 'ms-empty', text: '编译无问题。' }))
      return
    }
    for (const f of findings) {
      const lv = f.level === 'error' ? 'error' : (f.level === 'warn' ? 'warn' : 'info')
      const item = h('div', { class: 'ms-item', title: '点一下定位到这一块' }, [
        h('span', { class: 'ms-lv', 'data-lv': lv, text: lv }),
        h('span', { class: 'ms-txt' }, [
          h('span', { text: f.message || f.kind }),
          f.where ? h('span', { class: 'ms-where', text: `（${f.where}）` }) : null,
        ]),
      ])
      item.addEventListener('click', () => jumpTo(f.where))
      el.foot.appendChild(item)
    }
  }

  function jumpTo(where) {
    if (!where) return
    const index = blocks.findIndex((b) => b.id === where)
    if (index < 0) return
    /* 定位是文本级的：找到那个块的标题行，选中它。
     * 不去算像素偏移——行号比坐标系稳。 */
    const src = el.text.value
    const needle = `## ${blocks[index].title || ''}`
    let at = src.indexOf(`{#${where}`)
    if (at < 0) at = src.indexOf(needle)
    if (at < 0) return
    el.text.focus()
    el.text.setSelectionRange(at, at + 1)
    const line = src.slice(0, at).split('\n').length - 1
    el.text.scrollTop = Math.max(0, line * 20 - 40)
  }

  async function load() {
    try {
      const response = await fetch(endpoint, { headers: { accept: 'application/json' } })
      const body = await response.json()
      blocks = body.blocks || []
      lastSource = body.src || ''
      if (!dirty) el.text.value = lastSource
      renderFindings(body.findings || [], body.stats || {})
      const empty = !!body.empty
      setState(empty ? '还没有稿件' : (body.inSync ? '已同步' : '有差异'), empty ? '' : (body.inSync ? 'ok' : 'warn'))
      if (empty) {
        el.foot.appendChild(h('div', { class: 'ms-hint', text: '当前 deck 不是稿件生成的。写一份稿子就会接管它。' }))
      }
    } catch (error) {
      setState('读取失败', 'error')
      note('稿件面板读取失败：' + String((error && error.message) || error))
    }
  }

  async function save({ force = false } = {}) {
    if (inflight) return
    inflight = true
    clearTimeout(timer)
    setState(force ? '覆盖中…' : '保存中…')
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ src: el.text.value, force }),
      })
      const body = await response.json()
      blocks = body.blocks || blocks
      dirty = false
      lastSource = body.src || el.text.value
      /* deck 与稿件不一致不再拒写：服务端按稿件重建，并给一条 deck-rebased 警告。
       * 这里只把它显示成「画布上的改动已被覆盖」，不再让人点 force。 */
      const rebased = (body.findings || []).some((f) => f.kind === 'deck-rebased')
      renderFindings(body.findings || [], body.stats || {})

      if (body.wrote && body.inSync) {
        setState(`已同步 · ${body.stats && body.stats.ms != null ? body.stats.ms + 'ms' : ''}`.trim(), 'ok')
      } else if (rebased) {
        setState('已按稿件重建（画布改动被覆盖）', 'warn')
      } else if (body.refusal === 'no-manuscript') {
        setState('该 deck 没有稿件', 'warn')
        el.foot.insertBefore(h('div', { class: 'ms-banner' }, [
          h('div', { text: '当前 deck 是导入或旧路径生成的，没有块可以改。用这份稿子整份重建即可接管。' }),
          h('button', { text: '用稿件重建整份 deck', onclick: () => save({ force: true }) }),
        ]), el.foot.firstChild)
      } else if (body.wrote) {
        setState('已写入，有提示', 'warn')
      } else {
        setState('编译不过，未写入', 'error')
      }
    } catch (error) {
      setState('保存失败', 'error')
      note('稿件保存失败：' + String((error && error.message) || error))
    } finally {
      inflight = false
    }
  }

  function schedule() {
    dirty = true
    setState('未保存', 'warn')
    clearTimeout(timer)
    /* 防抖 700ms：编译不过时服务端不写盘，所以边打边存是安全的。 */
    timer = setTimeout(() => save(), 700)
  }

  function toggle(on) {
    const next = on == null ? document.body.dataset.msPanel !== 'off' : !on
    document.body.dataset.msPanel = next ? 'off' : 'on'
    localStorage.setItem('ppt-ms-panel', next ? 'off' : 'on')
    /* 画布是绝对定位铺满容器的，宽度变了要让它重算缩放。 */
    setTimeout(() => window.dispatchEvent(new Event('resize')), 200)
  }

  function mount() {
    ensureStyle()
    el.chips = h('div', { class: 'ms-chips' })
    el.foot = h('div', { class: 'ms-foot' }, [el.chips])
    el.state = h('span', { class: 'ms-state', text: '载入中…' })
    el.text = h('textarea', {
      spellcheck: 'false',
      placeholder: '在这里写稿。\n\n## 标题 {#p1 layout=cover}\nsubtitle: 一句话\n\n## 下一页 {#p2}\n- 第一条\n- 第二条',
    })
    el.text.addEventListener('input', schedule)
    el.text.addEventListener('keydown', (e) => {
      /* 编辑器有全局快捷键（Delete 删元素之类）。在稿子里打字时不能让它吃掉键盘事件。 */
      e.stopPropagation()
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save() }
    })
    el.text.addEventListener('keyup', (e) => e.stopPropagation())
    el.text.addEventListener('keypress', (e) => e.stopPropagation())

    const head = h('div', { class: 'ms-head' }, [
      h('span', { class: 'ms-title', text: '稿件' }),
      el.state,
      h('button', {
        text: '收起',
        title: '收起稿件面板（只看 deck）',
        style: 'height:22px;padding:0 8px;border:1px solid #d1d5db;border-radius:6px;background:#fff;font:inherit;cursor:pointer',
        onclick: () => toggle(false),
      }),
    ])
    const panel = h('aside', { id: 'ms-panel' }, [head, h('div', { class: 'ms-body' }, [el.text]), el.foot])

    const main = document.querySelector('main')
    main.insertBefore(panel, main.firstChild)

    /* 顶部栏放一个开关，收起后还能再打开。 */
    const bar = document.querySelector('.wb-bar')
    if (bar) {
      const btn = h('button', {
        'data-act': 'ms-toggle',
        text: '稿件',
        title: '显示/隐藏稿件面板',
        style: 'height:30px;padding:0 10px;border:1px solid #d1d5db;border-radius:7px;background:#fff;color:#374151;font:inherit;cursor:pointer',
        onclick: () => toggle(),
      })
      const anchor = bar.querySelector('.wb-quick')
      if (anchor) bar.insertBefore(btn, anchor)
      else bar.appendChild(btn)
    }

    if (localStorage.getItem('ppt-ms-panel') === 'off') document.body.dataset.msPanel = 'off'
    load()
  }

  /* 就地换会话：改端点 + 清掉旧会话的防抖保存/脏标记，再重载新会话的稿件。
   * 清 dirty 是为了避免把旧会话没保存完的稿子当成「新会话的未保存改动」继续留着；
   * 清 timer 是为了不让旧会话的防抖保存在换会话后打到新端点。 */
  function setApiBase(next) {
    clearTimeout(timer)
    dirty = false
    endpoint = next + '/ms'
    return load()
  }

  return { mount, load, save, toggle, setApiBase, get source() { return el.text ? el.text.value : '' } }
}
