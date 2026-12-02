/* 邮件工作台前端：无框架、无外部依赖；所有用户数据用 textContent 渲染，HTML 正文走沙箱 iframe。 */
(() => {
  'use strict'

  const BASE = (() => {
    const p = location.pathname
    return p.endsWith('/') ? p : p + '/'
  })()

  const $ = (id) => document.getElementById(id)
  const els = {
    status: $('status-line'), banner: $('banner'), accountWrap: $('account-wrap'), account: $('account'),
    mailboxes: $('mailboxes'), envelopes: $('envelopes'), listMeta: $('list-meta'), reader: $('reader'),
    pageLabel: $('page-label'), prev: $('prev'), next: $('next'), searchForm: $('search-form'),
    searchInput: $('search-input'), refresh: $('refresh'), compose: $('compose'), composer: $('composer'),
    composerForm: $('composer-form'), composerTitle: $('composer-title'), composerClose: $('composer-close'),
    composerCancel: $('composer-cancel'), composerSubmit: $('composer-submit'), fTo: $('f-to'), fCc: $('f-cc'),
    fBcc: $('f-bcc'), fSubject: $('f-subject'), fBody: $('f-body'), fSend: $('f-send'), toast: $('toast'),
  }

  const state = {
    status: null,
    account: '',
    mailboxes: [],
    mailbox: 'inbox',
    envelopes: [],
    page: 1,
    size: 30,
    queued: 0,
    query: '',
    selected: null,
    composeMode: 'compose',
    composeRef: null,
  }

  let toastTimer = null
  function toast(message, isError = false) {
    els.toast.textContent = message
    els.toast.classList.toggle('error', isError)
    els.toast.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { els.toast.hidden = true }, isError ? 6000 : 3200)
  }

  // ---- 渲染面生命周期（表面生命周期标准 §2/§5） ----
  /* 邮件工作台没有帧循环：隐藏时要停的是「在途请求 + HTML 正文渲染面」；
     回前台 rehydrate 重拉状态/列表并重开当前邮件——隐藏期间邮箱可能已经变了。
     AI 的观察与读写走服务端 mail_* 工具（Himalaya），与 UI 可见性无关。 */
  let renderSuspended = false
  let booted = false
  let rehydrating = null
  /* 正文 iframe 被释放过：resume 时必须重画，否则 hidden → background（可见但失焦，
     不经过 foreground）会留一片空白正文。 */
  let bodyReleased = false
  const inflight = new Set()

  const isAbortError = (e) => e?.name === 'AbortError' || e?.code === 'aborted'

  function abortInflight() {
    for (const controller of inflight) { try { controller.abort() } catch { /* 忽略 */ } }
    inflight.clear()
  }

  function suspendRender() {
    renderSuspended = true
    abortInflight()
    /* 释放 HTML 正文渲染面：srcdoc 里的图片/样式在隐藏期间没必要继续占内存。 */
    const frame = els.reader.querySelector('iframe.body-html')
    if (frame) { frame.srcdoc = ''; bodyReleased = true }
  }

  function resumeRender() {
    renderSuspended = false
    if (bodyReleased) {
      bodyReleased = false
      /* 重新走一遍 rehydrate（内含 in-flight 去重，紧随其后的 foreground 不会重复拉）。 */
      rehydrate()
    }
  }

  function rehydrate() {
    if (rehydrating) return rehydrating
    rehydrating = (async () => {
      /* 首次加载可能被「切到后台」打断（挂起会 abort 在途请求）：从 rehydrate 重新启动一次，
         否则 booted 永远为 false，回到前台也只剩空列表。 */
      if (!booted) return boot()
      const status = await loadStatus()
      if (!status?.configFound) return
      await loadMailboxes()
      await loadEnvelopes()
      const env = state.selected ? state.envelopes.find((item) => item.id === state.selected) : null
      if (env) await selectEnvelope(env)
      else if (state.selected) { state.selected = null; clearReader() }
    })().catch(() => { /* 恢复失败保留旧画面 */ }).finally(() => { rehydrating = null })
    return rehydrating
  }

  async function api(path, options = {}) {
    const controller = new AbortController()
    inflight.add(controller)
    try {
      const res = await fetch(BASE + path, {
        headers: options.body ? { 'content-type': 'application/json' } : undefined,
        ...options,
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      })
      let data = null
      try { data = await res.json() } catch { /* 非 JSON */ }
      if (!res.ok || data?.ok === false) {
        const err = new Error(data?.error || `HTTP ${res.status}`)
        err.code = data?.code || 'error'
        err.hint = data?.hint || ''
        throw err
      }
      return data
    } catch (e) {
      if (isAbortError(e)) {
        const err = new Error('请求已取消（表面不可见）')
        err.code = 'aborted'
        throw err
      }
      throw e
    } finally {
      inflight.delete(controller)
    }
  }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild) }

  function fmtDate(value) {
    if (!value) return ''
    const d = new Date(value)
    if (Number.isNaN(d.getTime())) return String(value)
    const now = new Date()
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    return d.toLocaleDateString('zh-CN', { year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric', month: '2-digit', day: '2-digit' })
  }

  function fmtDateTime(value) {
    if (!value) return ''
    const d = new Date(value)
    if (Number.isNaN(d.getTime())) return String(value)
    const pad = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  function fmtSize(n) {
    const v = Number(n) || 0
    if (v < 1024) return `${v} B`
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
    return `${(v / 1024 / 1024).toFixed(1)} MB`
  }

  function el(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  // ---- 状态与账户 ----
  async function loadStatus() {
    els.status.innerHTML = ''
    els.status.append(el('span', 'spinner'))
    els.status.append(document.createTextNode(' 正在检查 Himalaya…'))
    try {
      const status = await api('api/status')
      state.status = status
      renderStatus(status)
      return status
    } catch (e) {
      if (isAbortError(e)) return null
      els.status.textContent = `Himalaya 检查失败：${e.message}`
      showBanner([e.message, e.hint].filter(Boolean).join('\n'))
      return null
    }
  }

  function renderStatus(status) {
    els.status.textContent = status.configFound
      ? `${status.accounts.map((a) => a.name).join(', ') || '未配置账户'} · 已连接`
      : '未找到 Himalaya 配置'
    els.status.title = status.configFound
      ? [status.version, status.configPath].filter(Boolean).join('\n')
      : status.hint || ''
    if (status.configFound) {
      els.accountWrap.hidden = status.accounts.length <= 1
      clear(els.account)
      for (const a of status.accounts) {
        const opt = el('option', '', `${a.name}${a.default ? '（默认）' : ''}`)
        opt.value = a.name
        els.account.append(opt)
      }
      if (status.accounts.length) {
        state.account = state.account || status.accounts.find((a) => a.default)?.name || status.accounts[0].name
        els.account.value = state.account
      }
      hideBanner()
    } else {
      showConfigHelp(status)
    }
  }

  function hideBanner() { els.banner.hidden = true; els.banner.textContent = '' }

  function showBanner(text) {
    els.banner.hidden = false
    els.banner.textContent = text
  }

  function showConfigHelp(status) {
    els.banner.hidden = false
    clear(els.banner)
    const p1 = el('div', '', '还没有 Himalaya 配置，邮件工作台暂时连不上邮箱。')
    const p2 = el('div')
    p2.append(document.createTextNode('创建 '))
    p2.append(el('code', '', '%APPDATA%\\himalaya\\config.toml'))
    p2.append(document.createTextNode('（Windows）或 '))
    p2.append(el('code', '', '~/.config/himalaya/config.toml'))
    p2.append(document.createTextNode('，写入账户配置后点「刷新」。'))
    if (status.binary) {
      const p3 = el('div', '', `himalaya 可执行文件：${status.binary}`)
      els.banner.append(p1, p2, p3)
    } else {
      els.banner.append(p1, p2)
    }
    const hint = el('div', '', status.hint || '')
    hint.style.opacity = '.85'
    els.banner.append(hint)
  }

  // ---- 邮箱列表 ----
  async function loadMailboxes() {
    try {
      const data = await api(`api/mailboxes${state.account ? `?account=${encodeURIComponent(state.account)}` : ''}`)
      state.mailboxes = data.mailboxes || []
      renderMailboxes()
      if (!state.mailboxes.some((m) => m.name === state.mailbox)) {
        state.mailbox = state.mailboxes[0]?.name || 'inbox'
      }
    } catch (e) {
      if (isAbortError(e)) return
      toast(`读取邮箱失败：${e.message}`, true)
    }
  }

  const ROLE_LABEL = { inbox: '收件箱', sent: '已发送', drafts: '草稿', trash: '已删除', archive: '归档', spam: '垃圾邮件', junk: '垃圾邮件' }
  const NAME_LABEL = {
    inbox: '收件箱', 'sent messages': '已发送', sent: '已发送', drafts: '草稿', draft: '草稿',
    'deleted messages': '已删除', deleted: '已删除', trash: '已删除', junk: '垃圾邮件', spam: '垃圾邮件',
    archive: '归档', archives: '归档',
  }
  const folderLabel = (m) => ROLE_LABEL[String(m.role || '').toLowerCase()]
    || NAME_LABEL[String(m.name || '').toLowerCase().trim()]
    || m.name

  /**
   * 归档目标邮箱：以账户里真实存在的文件夹为准。
   * 很多账户（包括 QQ 邮箱）没有 archive —— 找不到就不显示「归档」按钮，而不是点了才报错。
   */
  function archiveTarget() {
    const hit = state.mailboxes.find((m) => {
      const role = String(m.role || '').trim().toLowerCase()
      const name = String(m.name || '').trim().toLowerCase()
      return role === 'archive' || name === 'archive' || name === 'archives' || name === '归档'
        || /(^|\s)archive(s)?$/.test(name)
    })
    return hit ? hit.name : null
  }

  function renderMailboxes() {
    clear(els.mailboxes)
    for (const m of state.mailboxes) {
      const btn = el('button', 'mailbox' + (m.name === state.mailbox ? ' active' : ''))
      btn.type = 'button'
      btn.append(el('span', 'name', folderLabel(m)))
      btn.title = m.name
      btn.addEventListener('click', () => {
        state.mailbox = m.name
        state.query = ''
        els.searchInput.value = ''
        state.page = 1
        renderMailboxes()
        loadEnvelopes()
      })
      els.mailboxes.append(btn)
    }
    if (!state.mailboxes.length) els.mailboxes.append(el('p', 'list-meta', '没有邮箱（检查 Himalaya 配置）'))
  }

  // ---- 列表 ----
  async function loadEnvelopes() {
    els.listMeta.textContent = '加载中…'
    try {
      const q = new URLSearchParams({
        mailbox: state.mailbox,
        page: String(state.page),
        size: String(state.size),
      })
      if (state.account) q.set('account', state.account)
      let data
      if (state.query) {
        q.set('q', state.query)
        data = await api(`api/search?${q.toString()}`)
      } else {
        data = await api(`api/envelopes?${q.toString()}`)
      }
      state.envelopes = data.envelopes || []
      state.queued = data.queued || 0
      renderEnvelopes()
    } catch (e) {
      if (isAbortError(e)) { els.listMeta.textContent = '已挂起（表面不可见）'; return }
      state.envelopes = []
      renderEnvelopes()
      els.listMeta.textContent = `加载失败：${e.message}`
      if (e.hint) toast(e.hint, true)
    }
  }

  function renderEnvelopes() {
    clear(els.envelopes)
    for (const env of state.envelopes) {
      const li = el('li', 'envelope' + (env.seen ? '' : ' unread') + (state.selected === env.id ? ' active' : ''))
      li.tabIndex = 0
      li.dataset.id = env.id
      const box = el('div')
      const row = el('div', 'row')
      row.append(el('span', 'from', env.fromText || '(未知发件人)'))
      const date = el('span', 'date', fmtDate(env.date))
      row.append(date)
      box.append(row)
      const subject = el('div', 'subject', env.subject || '(无主题)')
      if (env.hasAttachment) subject.append(el('span', 'attach-mark', ' 📎'))
      box.append(subject)
      li.append(box)
      const open = () => selectEnvelope(env)
      li.addEventListener('click', open)
      li.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open() } })
      els.envelopes.append(li)
    }
    if (!state.envelopes.length) {
      els.listMeta.textContent = state.query ? '没有匹配的邮件' : '这个邮箱是空的'
    } else {
      const from = (state.page - 1) * state.size + 1
      const to = from + state.envelopes.length - 1
      els.listMeta.textContent = `${state.query ? '搜索结果 · ' : ''}${from}–${to} 封${state.queued ? ` · 共 ${state.queued}` : ''}`
    }
    els.pageLabel.textContent = `第 ${state.page} 页`
    els.prev.disabled = state.page <= 1
    els.next.disabled = state.envelopes.length < state.size
  }

  // ---- 阅读 ----
  async function selectEnvelope(env) {
    state.selected = env.id
    for (const li of els.envelopes.children) li.classList.toggle('active', li.dataset.id === env.id)
    els.reader.classList.add('empty')
    els.reader.classList.add('open')
    clear(els.reader)
    els.reader.append(el('p', 'list-meta', '正在读取…'))
    try {
      const q = new URLSearchParams({ id: env.id, mailbox: state.mailbox, markSeen: '1' })
      if (state.account) q.set('account', state.account)
      const data = await api(`api/message?${q.toString()}`)
      renderMessage(data.message, env)
      env.seen = true
      const li = [...els.envelopes.children].find((n) => n.dataset.id === env.id)
      if (li) li.classList.remove('unread')
    } catch (e) {
      if (isAbortError(e)) return
      clear(els.reader)
      els.reader.append(el('p', 'list-meta', `读取失败：${e.message}`))
      if (e.hint) toast(e.hint, true)
    }
  }

  function renderMessage(msg, env) {
    els.reader.classList.remove('empty')
    clear(els.reader)
    const wrap = el('div', 'reader-inner')
    els.reader.append(wrap)

    const head = el('div', 'reader-head')
    head.append(el('h2', '', msg.subject || '(无主题)'))

    const meta = el('div', 'meta-line')
    meta.append(el('span', 'who', msg.fromText || '(未知发件人)'))
    if (msg.toText) {
      meta.append(el('span', 'sep', '·'))
      meta.append(el('span', '', `至 ${msg.toText}`))
    }
    if (msg.ccText) {
      meta.append(el('span', 'sep', '·'))
      meta.append(el('span', '', `抄送 ${msg.ccText}`))
    }
    meta.append(el('span', 'sep', '·'))
    meta.append(el('span', '', fmtDateTime(msg.date) || fmtDate(env?.date)))
    head.append(meta)
    wrap.append(head)

    const actions = el('div', 'reader-actions')
    const btn = (label, cls, fn) => {
      const b = el('button', cls ? `btn ${cls}` : 'btn', label)
      b.type = 'button'
      b.addEventListener('click', fn)
      actions.append(b)
      return b
    }
    btn('回复', '', () => openComposer('reply', msg))
    btn('转发', '', () => openComposer('forward', msg))
    /* 草稿箱里读到的就是一封待发草稿：直接发掉，不用把正文重新敲一遍。 */
    if (/draft/i.test(String(state.mailbox)) && (env?.id || state.selected)) {
      btn('发送这封草稿', 'solid', async () => {
        if (!confirm('立即发送这封草稿？发送后不可撤销。')) return
        try {
          const r = await api('api/send-draft', {
            method: 'POST',
            body: { id: env?.id || state.selected, mailbox: state.mailbox, account: state.account || undefined },
          })
          toast(r.message || '已发送')
          clearReader()
          state.selected = null
          await loadEnvelopes()
        } catch (e) { toast(e.message, true) }
      })
    }
    btn('标为未读', '', async () => {
      try {
        await api('api/flag', { method: 'POST', body: { action: 'remove', flag: 'seen', ids: [env?.id || state.selected], mailbox: state.mailbox, account: state.account || undefined } })
        toast('已标为未读')
        state.selected = null
        await loadEnvelopes()
        clearReader()
      } catch (e) { toast(e.message, true) }
    })
    const archiveTo = archiveTarget()
    if (archiveTo && archiveTo !== state.mailbox) {
      btn('归档', '', async () => {
        try {
          await api('api/move', { method: 'POST', body: { ids: [env?.id], to: archiveTo, from: state.mailbox, account: state.account || undefined } })
          toast(`已归档到 ${archiveTo}`)
          clearReader()
          state.selected = null
          await loadEnvelopes()
        } catch (e) { toast(e.message, true) }
      })
    }
    btn('删除', 'danger', async () => {
      if (!confirm('把这封邮件移入回收站？')) return
      try {
        await api('api/delete', { method: 'POST', body: { ids: [env?.id], mailbox: state.mailbox, account: state.account || undefined } })
        toast('已移入回收站')
        clearReader()
        state.selected = null
        await loadEnvelopes()
      } catch (e) { toast(e.message, true) }
    })
    wrap.append(actions)

    if (msg.attachments?.length) {
      const list = el('div', 'attachments')
      for (const a of msg.attachments) {
        const q = new URLSearchParams({ id: env?.id || msg.messageId || '', attId: a.id, mailbox: state.mailbox })
        if (state.account) q.set('account', state.account)
        const link = el('a', 'attachment')
        link.href = `${BASE}api/attachment?${q.toString()}`
        link.setAttribute('download', a.filename)
        link.append(el('span', '', `📎 ${a.filename}`))
        link.append(el('span', 'size', fmtSize(a.size)))
        list.append(link)
      }
      wrap.append(list)
    }

    if (msg.html) {
      if (renderSuspended) {
        /* 表面不可见：不建正文 iframe（隐藏期间没人看），回来时 rehydrate 会重开这封邮件。 */
        wrap.append(el('p', 'empty-state', '（正文已挂起，返回后自动恢复）'))
      } else {
        const frame = el('iframe', 'body-html')
        frame.setAttribute('sandbox', '')
        frame.setAttribute('referrerpolicy', 'no-referrer')
        frame.srcdoc = msg.html
        wrap.append(frame)
        bodyReleased = false
      }
    } else if (msg.text) {
      wrap.append(el('pre', 'body-text', msg.text))
    } else {
      wrap.append(el('p', 'empty-state', '（无正文）'))
    }
  }

  function clearReader() {
    els.reader.classList.add('empty')
    els.reader.classList.remove('open')
    clear(els.reader)
    const box = el('div', 'empty-state')
    box.append(el('p', 'big', '未选择邮件'))
    box.append(el('p', '', '从左侧选一个邮箱，点开列表中的一封。'))
    els.reader.append(box)
  }

  // ---- 撰写 ----
  function openComposer(mode, msg) {
    state.composeMode = mode
    state.composeRef = msg || null
    const titles = { compose: '写邮件', reply: '回复', forward: '转发' }
    els.composerTitle.textContent = titles[mode] || '写邮件'
    els.composerSubmit.textContent = els.fSend.checked ? '发送' : '保存草稿'
    els.fSend.checked = false
    els.fTo.value = ''
    els.fCc.value = ''
    els.fBcc.value = ''
    els.fSubject.value = ''
    els.fBody.value = ''
    if (mode === 'reply' && msg) {
      els.fTo.value = (msg.from || []).map((p) => p.address).filter(Boolean).join(', ')
      els.fSubject.value = /^re:/i.test(msg.subject || '') ? msg.subject : `Re: ${msg.subject || ''}`
    } else if (mode === 'forward' && msg) {
      els.fSubject.value = /^fwd:/i.test(msg.subject || '') ? msg.subject : `Fwd: ${msg.subject || ''}`
      els.fBody.value = `\n\n---------- 转发邮件 ----------\n发件人：${msg.fromText || ''}\n时间：${msg.date || ''}\n主题：${msg.subject || ''}\n`
    }
    if (typeof els.composer.showModal === 'function') els.composer.showModal()
    else els.composer.setAttribute('open', '')
    setTimeout(() => els.fTo.focus(), 30)
  }

  function closeComposer() {
    if (typeof els.composer.close === 'function') els.composer.close()
    else els.composer.removeAttribute('open')
  }

  async function submitComposer(ev) {
    ev.preventDefault()
    const send = els.fSend.checked
    const body = {
      to: els.fTo.value.trim(),
      cc: els.fCc.value.trim() || undefined,
      bcc: els.fBcc.value.trim() || undefined,
      subject: els.fSubject.value,
      body: els.fBody.value,
      send,
      account: state.account || undefined,
    }
    if (!body.to) { toast('至少需要一个收件人', true); return }
    els.composerSubmit.disabled = true
    try {
      if (state.composeMode === 'reply') {
        await api('api/reply', { method: 'POST', body: { ...body, id: state.composeRef?.id, mailbox: state.mailbox } })
      } else if (state.composeMode === 'forward') {
        await api('api/forward', { method: 'POST', body: { ...body, id: state.composeRef?.id, mailbox: state.mailbox } })
      } else {
        await api('api/compose', { method: 'POST', body })
      }
      toast(send ? '已发送' : '草稿已保存')
      closeComposer()
      if (state.mailbox === 'drafts') await loadEnvelopes()
    } catch (e) {
      toast(`${e.message}${e.hint ? `\n${e.hint}` : ''}`, true)
    } finally {
      els.composerSubmit.disabled = false
    }
  }

  // ---- 事件绑定 ----
  els.compose.addEventListener('click', () => openComposer('compose'))
  els.refresh.addEventListener('click', async () => {
    await loadStatus()
    if (!state.status?.configFound) return
    await loadMailboxes()
    await loadEnvelopes()
  })
  els.account.addEventListener('change', async () => {
    state.account = els.account.value
    state.selected = null
    clearReader()
    await loadMailboxes()
    await loadEnvelopes()
  })
  els.prev.addEventListener('click', () => { if (state.page > 1) { state.page -= 1; loadEnvelopes() } })
  els.next.addEventListener('click', () => { if (state.envelopes.length === state.size) { state.page += 1; loadEnvelopes() } })
  els.searchForm.addEventListener('submit', (ev) => {
    ev.preventDefault()
    const q = els.searchInput.value.trim()
    state.query = q
    state.page = 1
    state.selected = null
    clearReader()
    loadEnvelopes()
  })
  els.composerForm.addEventListener('submit', submitComposer)
  els.composerClose.addEventListener('click', closeComposer)
  els.composerCancel.addEventListener('click', closeComposer)
  els.fSend.addEventListener('change', () => { els.composerSubmit.textContent = els.fSend.checked ? '发送' : '保存草稿' })
  els.composer.addEventListener('cancel', (ev) => { ev.preventDefault(); closeComposer() })
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && els.composer.open) closeComposer()
  })

  // 搜索语法提示
  els.searchInput.title = 'Himalaya 查询语法：from alice@example.com / subject invoice / from boss and after 2026-01-01 / flag unseen / order by date desc'

  /* 启动：可重入。被挂起打断（请求 abort）时清掉 bootPromise，回到前台可由 rehydrate 再启动一次。 */
  let bootPromise = null
  function boot() {
    if (bootPromise) return bootPromise
    bootPromise = (async () => {
      const status = await loadStatus()
      if (!status?.configFound) { booted = true; return }
      await loadMailboxes()
      await loadEnvelopes()
      booted = true
    })()
    /* 挂上 catch：既避免未处理拒绝告警，也让失败后还能重试。 */
    bootPromise.catch(() => { bootPromise = null })
    return bootPromise
  }

  boot()

  /* 宿主可见性订阅（portal/浮标同源 postMessage）：hidden 挂起渲染面，回前台 rehydrate。
     与 boot 并发注册是安全的——rehydrate 用 bootPromise/rehydrating 去重，不会双拉。 */
  if (window.CapyclawVisibility && typeof window.CapyclawVisibility.attach === 'function') {
    window.CapyclawVisibility.attach({ suspendRender, resumeRender, rehydrate })
  }
})()
