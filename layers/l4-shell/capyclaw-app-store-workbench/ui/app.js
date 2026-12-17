/**
 * 应用商店 UI：目录/搜索/标签过滤/详情卡/安装进度/已安装拖动排序。
 * 数据面与 AI 工具面同源：/api/catalog、/api/state、/api/install、/api/uninstall、/api/order、
 * /api/app-data（数据空间预览）、/api/purge-data（独立清除数据）。
 * 生命周期走内核 visibility.js（CapyclawVisibility），隐藏时停轮询、回前台 rehydrate。
 */
(() => {
  const $ = (sel) => document.querySelector(sel)
  const state = { apps: [], snapshot: null, query: '', tag: '', lastStateJson: '', polling: null, dragId: null, wallDragId: null, sid: '', wall: { surfaces: [], error: null } }
  /* sid 从宿主主区路径的 /s/<sid>/ 段解码；独立打开/旧路径无 sid 时展示墙降级为提示。 */
  const sidMatch = location.pathname.match(/\/s\/([^/]+)\//)
  state.sid = sidMatch ? decodeURIComponent(sidMatch[1]) : ''

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  /* cap-chips:start —— 能力 chip 渲染（可单测纯函数：test/ui-caps.test.mjs 按标记提取本段进 vm）。
   * catalog 的 capabilities 是 {id,title,description} 对象数组：显示 title（回退 id），
   * description 放 title 属性做 tooltip；兼容旧的纯字符串条目。 */
  const capChip = (c) => {
    if (c == null) return ''
    const label = typeof c === 'string' ? c : (c.title || c.id || '')
    const desc = typeof c === 'object' && c.description ? String(c.description) : ''
    return `<span class="chip"${desc ? ` title="${esc(desc)}"` : ''}>${esc(label)}</span>`
  }
  /* cap-chips:end */
  const api = async (path, opts) => {
    const res = await fetch(path, opts)
    const body = await res.json().catch(() => ({}))
    if (!res.ok || body.ok === false) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { code: body.code })
    return body
  }
  const post = (path, payload) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })

  let toastTimer = null
  function toast(msg, isErr = false) {
    const el = $('#toast')
    el.textContent = msg
    el.classList.toggle('err', isErr)
    el.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { el.hidden = true }, 2600)
  }

  /* ---------- 数据空间（卸载确认与详情「存储空间」共用同一投影与格式化） ---------- */
  function fmtBytes(n) {
    const b = Number(n) || 0
    if (b < 1024) return `${b} B`
    const units = ['KB', 'MB', 'GB', 'TB']
    let v = b / 1024
    let i = 0
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
    return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
  }

  /* appData 投影：逐目录 scope:path＋人类可读体积＋不存在标注＋合计。 */
  function dataDirsHtml(data) {
    const dirs = data?.dirs || []
    if (!dirs.length) return ''
    const rows = dirs.map((d) => `<div class="data-dir${d.exists ? '' : ' missing'}">
        <code class="tool">${esc(d.scope)}:${esc(d.path)}</code>
        <span class="data-size">${d.exists ? fmtBytes(d.bytes) : '不存在'}</span>
      </div>`).join('')
    return `<div class="data-dirs">${rows}
      <div class="data-total">合计 <strong>${fmtBytes(data.totalBytes || 0)}</strong></div></div>`
  }

  /* ---------- 渲染 ---------- */
  function cardHtml(app, { installed }) {
    const tags = (app.tags || []).slice(0, 3).map((t) => `<span class="chip">${esc(t)}</span>`).join('')
    const stateBadge = installed ? '<span class="state">已安装</span>' : ''
    const handle = installed ? '<span class="handle" title="拖动排序">⠿</span>' : ''
    const action = installed
      ? `<button class="btn danger" data-act="uninstall" data-id="${esc(app.id)}">卸载</button>`
      : `<button class="btn primary" data-act="install" data-id="${esc(app.id)}">安装</button>`
    return `<article class="card" data-id="${esc(app.id)}" ${installed ? 'draggable="true"' : ''}>
      ${stateBadge}
      <div class="card-head">${handle}
        <div class="icon" style="background:${esc(app.color || '#5b9bd5')}">${esc(app.icon || '📦')}</div>
        <div><div class="card-title">${esc(app.name)}<span class="card-ver">v${esc(app.version)}</span></div>
        <div class="detail-sub">${esc(app.author || '')}</div></div>
      </div>
      <p class="tagline">${esc(app.tagline)}</p>
      <div class="chips">${tags}</div>
      <div class="meta"><span>⬇ ${Number(app.downloads || 0).toLocaleString()}</span><span>★ ${esc(app.rating ?? '-')}</span><span>${esc(app.sourceId || '')}</span></div>
      <div class="card-foot"><button class="btn" data-act="detail" data-id="${esc(app.id)}">详情</button>${action}</div>
    </article>`
  }

  function filtered() {
    const q = state.query.trim().toLowerCase()
    return state.apps.filter((a) => {
      if (state.tag && !(a.tags || []).includes(state.tag)) return false
      if (!q) return true
      return [a.name, a.id, a.tagline, a.intro, (a.tags || []).join(' '), (a.tools || []).join(' ')].join(' ').toLowerCase().includes(q)
    })
  }

  function render() {
    const list = filtered()
    const installed = list.filter((a) => a.installed)
    const rest = list.filter((a) => !a.installed)
    $('#installedSection').hidden = installed.length === 0
    $('#installedCount').textContent = installed.length ? `(${installed.length})` : ''
    $('#catalogCount').textContent = `(${rest.length})`
    $('#installedGrid').innerHTML = installed.map((a) => cardHtml(a, { installed: true })).join('')
    $('#catalogGrid').innerHTML = rest.map((a) => cardHtml(a, { installed: false })).join('')
    $('#empty').hidden = rest.length > 0 || installed.length > 0
    renderTags()
    renderSourceBadge()
  }

  function renderTags() {
    const tags = [...new Set(state.apps.flatMap((a) => a.tags || []))]
    $('#tags').innerHTML = [`<button class="tag-chip ${state.tag ? '' : 'on'}" data-tag="">全部</button>`]
      .concat(tags.map((t) => `<button class="tag-chip ${state.tag === t ? 'on' : ''}" data-tag="${esc(t)}">${esc(t)}</button>`)).join('')
  }

  function renderSourceBadge() {
    const srcs = state.snapshot?.sources || []
    const live = srcs.some((s) => s.realtime)
    const el = $('#sourceBadge')
    el.textContent = srcs.length ? `${srcs.map((s) => s.title || s.id).join(' + ')}${live ? ' · 实时' : ' · 离线快照'}` : '无信息源'
    el.classList.toggle('live', live)
  }

  /* ---------- 主区展示墙（portal-hud state/claim） ---------- */
  const WALL_NOTICE = '主区展示墙需宿主登录态：请在 DSH 主区新会话查看；下方为商店目录'
  const findSurface = (id) => (state.wall.surfaces || []).find((s) => s.id === id)

  async function loadWall() {
    if (!state.sid) { state.wall.error = 'no-sid'; renderWall(); return }
    try {
      const res = await fetch('/__portal_hud__/state?sid=' + encodeURIComponent(state.sid))
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body.ok === false) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { code: body.code })
      state.wall.surfaces = (body.surfaces || []).filter((s) => !s.builtin)
      state.wall.error = null
    } catch (e) {
      state.wall.error = e.message || String(e)
    }
    renderWall()
  }

  /* 按 wallOrder 排（未列出的按返回顺序追加，sort 稳定），过滤 wallHidden。 */
  function wallOrdered() {
    const snap = state.snapshot || {}
    const order = Array.isArray(snap.wallOrder) ? snap.wallOrder : []
    const hidden = new Set(Array.isArray(snap.wallHidden) ? snap.wallHidden : [])
    const all = state.wall.surfaces || []
    const visible = all.filter((s) => !hidden.has(s.id))
    visible.sort((a, b) => {
      const ia = order.indexOf(a.id)
      const ib = order.indexOf(b.id)
      if (ia >= 0 && ib >= 0) return ia - ib
      if (ia >= 0) return -1
      if (ib >= 0) return 1
      return 0
    })
    return { visible, hiddenList: all.filter((s) => hidden.has(s.id)) }
  }

  function wallCardHtml(s) {
    return `<article class="card wall-card" data-id="${esc(s.id)}" draggable="true">
      <div class="card-head"><span class="handle" title="拖动排序">⠿</span>
        <div class="icon" style="background:#5b9bd5">${esc((s.title || s.id).slice(0, 1))}</div>
        <div><div class="card-title">${esc(s.title || s.id)}</div>
        <div class="detail-sub">${esc(s.slug || '')}${s.suite ? ' · ' + esc(s.suite) : ''}</div></div>
      </div>
      <div class="meta"><span>${esc(s.path || '')}</span></div>
      <div class="card-foot">
        <button class="btn primary" data-act="wall-open" data-id="${esc(s.id)}">打开</button>
        <button class="btn" data-act="wall-detail" data-id="${esc(s.id)}">详情</button>
        <button class="btn danger" data-act="wall-remove" data-id="${esc(s.id)}">移除</button>
      </div>
    </article>`
  }

  function renderWall() {
    const notice = $('#wallNotice')
    const grid = $('#wallGrid')
    const hiddenWrap = $('#wallHiddenWrap')
    $('#wallSection').hidden = false
    if (state.wall.error || !state.sid) {
      notice.hidden = false
      notice.textContent = WALL_NOTICE
      grid.innerHTML = ''
      hiddenWrap.hidden = true
      $('#wallCount').textContent = ''
      return
    }
    notice.hidden = true
    const { visible, hiddenList } = wallOrdered()
    $('#wallCount').textContent = visible.length ? `(${visible.length})` : ''
    grid.innerHTML = visible.map(wallCardHtml).join('')
    hiddenWrap.hidden = hiddenList.length === 0
    $('#wallHiddenList').innerHTML = hiddenList.map((s) => `
      <div class="hidden-item" data-id="${esc(s.id)}">
        <span>${esc(s.title || s.id)} <code class="tool">${esc(s.slug || '')}</code></span>
        <button class="btn" data-act="wall-unhide" data-id="${esc(s.id)}">恢复</button>
      </div>`).join('')
  }

  async function wallOpen(id) {
    const s = findSurface(id)
    if (!s) return
    try {
      const res = await fetch('/__portal_hud__/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sid: state.sid, kind: s.slug }) })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body.ok === false) {
        toast(body.lockedTo ? `会话已固化到「${body.lockedTo}」，无法认领 ${s.title || s.id}` : `认领失败：${body.error || 'HTTP ' + res.status}`, true)
        return
      }
      toast(`已认领当前会话到 ${s.title || s.id}`)
    } catch (e) { toast(`认领失败：${e.message}`, true) }
  }

  function openWallDetail(id) {
    const s = findSurface(id)
    if (!s) return
    const app = state.apps.find((a) => a.id === s.suite || a.id === s.slug)
    const caps = app ? (app.capabilities || []).map(capChip).join('') : ''
    const tools = app ? (app.tools || []).map((t) => `<code class="tool">${esc(t)}</code>`).join(' ') : ''
    $('#modalBody').innerHTML = `
      <div class="detail-head">
        <div class="icon" style="background:${esc(app?.color || '#5b9bd5')}">${esc(app?.icon || '🧰')}</div>
        <div><div class="detail-title">${esc(s.title || s.id)}</div>
        <div class="detail-sub">${esc(s.slug || '')}${s.suite ? ' · ' + esc(s.suite) : ''}</div></div>
      </div>
      <div class="detail-sec"><h3>表面信息</h3>
        <dl class="kv">
          <dt>id</dt><dd>${esc(s.id)}</dd>
          <dt>suite</dt><dd>${esc(s.suite || '—')}</dd>
          <dt>path</dt><dd>${esc(s.path || '')}</dd>
          <dt>lastAt</dt><dd>${esc(s.lastAt || '')}</dd>
        </dl>
      </div>
      ${app ? `<div class="detail-intro">${esc(app.intro)}</div>
      <div class="detail-sec"><h3>能力</h3><div class="chips">${caps || '<span class="chip">—</span>'}</div></div>
      <div class="detail-sec"><h3>工具面</h3><div class="chips">${tools || '<span class="chip">—</span>'}</div></div>` : ''}
      <div class="detail-intro">移除只把该工作台从主区展示墙隐藏，不卸载插件；真实卸载请在对话里说『卸载 X』，走插件管理并需确认。</div>
      <div class="detail-foot"><button class="btn ghost" data-act="close">关闭</button></div>`
    $('#modal').hidden = false
  }

  function confirmWallRemove(id) {
    const s = findSurface(id)
    if (!s) return
    $('#modalBody').innerHTML = `
      <div class="detail-title">移除「${esc(s.title || s.id)}」？</div>
      <div class="detail-intro">移除只把该工作台从主区展示墙隐藏，不卸载插件；真实卸载请在对话里说『卸载 X』，走插件管理并需确认。可随时在「已隐藏」里恢复。</div>
      <div class="detail-foot">
        <button class="btn danger" data-act="wall-hide-confirm" data-id="${esc(id)}">确认移除</button>
        <button class="btn ghost" data-act="close">取消</button>
      </div>`
    $('#modal').hidden = false
  }

  async function doWallHide(id) {
    try { await post('api/wall-hide', { id }); closeDetail(); toast(`已隐藏 ${id}（未卸载）`); await reload() }
    catch (e) { toast(`隐藏失败：${e.message}`, true) }
  }

  async function doWallUnhide(id) {
    try { await post('api/wall-unhide', { id }); toast(`已恢复 ${id}`); await reload() }
    catch (e) { toast(`恢复失败：${e.message}`, true) }
  }

  async function commitWallOrder(ids) {
    try { await post('api/wall-order', { order: ids }); await reload() }
    catch (e) { toast(`排序失败：${e.message}`, true) }
  }

  /* ---------- 详情 ---------- */
  async function openDetail(id) {
    const app = state.apps.find((a) => a.id === id)
    if (!app) return
    const caps = (app.capabilities || []).map(capChip).join('')
    const tools = (app.tools || []).map((t) => `<code class="tool">${esc(t)}</code>`).join(' ')
    const rec = app.installRecord
    $('#modalBody').innerHTML = `
      <div class="detail-head">
        <div class="icon" style="background:${esc(app.color || '#5b9bd5')}">${esc(app.icon || '📦')}</div>
        <div><div class="detail-title">${esc(app.name)} <span class="card-ver">v${esc(app.version)}</span></div>
        <div class="detail-sub">${esc(app.author || '')} · ${esc(app.license || '')} · 更新 ${esc(app.updatedAt || '')}</div></div>
      </div>
      <div class="detail-intro">${esc(app.intro)}</div>
      <div class="detail-sec"><h3>能力</h3><div class="chips">${caps || '<span class="chip">—</span>'}</div></div>
      <div class="detail-sec"><h3>工具面</h3><div class="chips">${tools || '<span class="chip">—</span>'}</div></div>
      <div class="detail-sec"><h3>来源与安装</h3>
        <dl class="kv">
          <dt>包名</dt><dd>${esc(app.package || '')}</dd>
          <dt>信息源</dt><dd>${esc(app.sourceId || '')}</dd>
          <dt>安装后端</dt><dd>${esc(app.install?.backend || 'local-demo')}</dd>
          <dt>社区</dt><dd>${esc(app.community || '')}</dd>
          <dt>状态</dt><dd>${app.installed ? `已安装（${esc(rec?.installedAt || '')}，${rec?.simulated ? '本地模拟' : '真实'}）` : '未安装'}</dd>
        </dl>
      </div>
      ${app.installed ? `<div class="detail-sec" id="storageSec" data-id="${esc(id)}"><h3>存储空间</h3><div class="detail-intro">读取中…</div></div>` : ''}
      <ul class="stages" id="stages" hidden></ul>
      <div class="detail-foot">
        ${app.installed
          ? `<button class="btn danger" data-act="uninstall" data-id="${esc(app.id)}">卸载</button>`
          : `<button class="btn primary" data-act="install" data-id="${esc(app.id)}">安装</button>`}
        <button class="btn ghost" data-act="close">关闭</button>
      </div>`
    $('#modal').hidden = false
    /* 存储空间区：与卸载确认模态共用 appData 投影；异步填充，data-id 校验防串页。 */
    if (app.installed) {
      try {
        const data = await api('api/app-data?id=' + encodeURIComponent(id))
        const sec = $('#storageSec')
        if (sec && sec.dataset.id === id) {
          const hasDirs = (data.dirs || []).length > 0
          sec.innerHTML = `<h3>存储空间</h3>
            ${dataDirsHtml(data) || '<div class="detail-intro">该 app 未声明数据目录，没有运行时数据可管理。</div>'}
            <div class="detail-foot"><button class="btn danger" data-act="purge-data" data-id="${esc(id)}" ${hasDirs ? '' : 'disabled'}>清除数据</button></div>`
        }
      } catch (e) {
        const sec = $('#storageSec')
        if (sec && sec.dataset.id === id) sec.innerHTML = `<h3>存储空间</h3><div class="detail-intro">读取失败：${esc(e.message)}</div>`
      }
    }
  }
  const closeDetail = () => { $('#modal').hidden = true }

  /* ---------- 动作 ---------- */
  async function reload() {
    const [cat, snap] = await Promise.all([api('api/catalog'), api('api/state')])
    state.apps = cat.apps || []
    state.snapshot = snap
    state.lastStateJson = JSON.stringify({ installed: snap.installed, order: snap.order, wallOrder: snap.wallOrder, wallHidden: snap.wallHidden })
    render()
    renderWall()
  }

  async function doInstall(id) {
    const stagesEl = $('#stages')
    const inModal = !$('#modal').hidden && stagesEl
    if (inModal) { stagesEl.hidden = false; stagesEl.innerHTML = '<li>安装中…</li>' }
    toast(`安装 ${id} …`)
    try {
      const res = await post('api/install', { id })
      if (inModal) {
        stagesEl.innerHTML = ''
        for (const s of res.stages || []) {
          stagesEl.insertAdjacentHTML('beforeend', `<li class="done">✓ ${esc(s.stage)}（${s.pct}%）</li>`)
          await new Promise((r) => setTimeout(r, 90))
        }
      }
      toast(`${res.app?.name || id} 安装完成${res.record?.simulated ? '（本地演示）' : ''}`)
      await reload()
      if (inModal) openDetail(id)
    } catch (e) {
      toast(e.code === 'ALREADY_INSTALLED' ? '已经安装过了' : `安装失败：${e.message}`, true)
      if (inModal) stagesEl.hidden = true
    }
  }

  /* 数据动作确认模态（卸载 / 清除数据共用组件）：先预览声明目录体积再确认。 */
  async function confirmDataAction(id, mode) {
    const app = state.apps.find((a) => a.id === id)
    let data
    try { data = await api('api/app-data?id=' + encodeURIComponent(id)) }
    catch (e) { toast(`读取数据目录失败：${e.message}`, true); return }
    const dirs = data.dirs || []
    const isUninstall = mode === 'uninstall'
    const name = esc(app?.name || id)
    const intro = isUninstall
      ? '卸载将从已安装区移除该 app，并清理展示墙上的对应条目。'
      : '清除数据只删除该 app 清单声明的数据目录，不卸载 app；操作不可恢复。'
    const noDirs = dirs.length ? '' : `<div class="detail-intro">该 app 未声明数据目录，${isUninstall ? '卸载不删任何数据' : '没有可清除的数据'}。</div>`
    const checkbox = isUninstall
      ? `<label class="purge-check"><input type="checkbox" id="purgeOnUninstall" ${dirs.length ? 'checked' : 'disabled'}>同时删除应用数据（不可恢复）</label>`
      : ''
    $('#modalBody').innerHTML = `
      <div class="detail-title">${isUninstall ? `卸载「${name}」？` : `清除「${name}」的数据？`}</div>
      <div class="detail-intro">${intro}</div>
      ${dataDirsHtml(data)}
      ${noDirs}
      ${checkbox}
      <div class="detail-foot">
        <button class="btn danger" data-act="${isUninstall ? 'uninstall-confirm' : 'purge-confirm'}" data-id="${esc(id)}">${isUninstall ? '确认卸载' : '确认清除'}</button>
        <button class="btn ghost" data-act="close">取消</button>
      </div>`
    $('#modal').hidden = false
  }

  async function doUninstall(id) {
    const box = $('#purgeOnUninstall')
    const purgeData = !!(box && box.checked)
    try {
      const res = await post('api/uninstall', { id, purgeData })
      const errs = res.errors || []
      if (errs.length) toast(`已卸载 ${id}；删除数据 ${fmtBytes(res.totalBytes || 0)}，失败目录：${errs.map((x) => x.path).join('、')}`, true)
      else toast(`已卸载 ${id}${purgeData ? `，删除数据 ${fmtBytes(res.totalBytes || 0)}` : '（数据保留）'}`)
      closeDetail()
      await reload()
    } catch (e) { toast(`卸载失败：${e.message}`, true) }
  }

  async function doPurgeData(id) {
    try {
      const res = await post('api/purge-data', { id })
      const errs = res.errors || []
      if (errs.length) toast(`已清除 ${fmtBytes(res.totalBytes || 0)}，失败目录：${errs.map((x) => x.path).join('、')}`, true)
      else toast(`已清除 ${id} 的数据 ${fmtBytes(res.totalBytes || 0)}`)
      closeDetail()
      await reload()
    } catch (e) { toast(`清除失败：${e.message}`, true) }
  }

  async function commitOrder(ids) {
    try { await post('api/order', { order: ids }); await reload() }
    catch (e) { toast(`排序失败：${e.message}`, true) }
  }

  /* ---------- 事件 ---------- */
  document.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-act]')
    if (btn) {
      const { act, id } = btn.dataset
      if (act === 'detail') openDetail(id)
      else if (act === 'install') doInstall(id)
      else if (act === 'uninstall') confirmDataAction(id, 'uninstall')
      else if (act === 'uninstall-confirm') doUninstall(id)
      else if (act === 'purge-data') confirmDataAction(id, 'purge')
      else if (act === 'purge-confirm') doPurgeData(id)
      else if (act === 'close') closeDetail()
      else if (act === 'wall-open') wallOpen(id)
      else if (act === 'wall-detail') openWallDetail(id)
      else if (act === 'wall-remove') confirmWallRemove(id)
      else if (act === 'wall-hide-confirm') doWallHide(id)
      else if (act === 'wall-unhide') doWallUnhide(id)
      return
    }
    const chip = ev.target.closest('[data-tag]')
    if (chip) { state.tag = chip.dataset.tag; render(); return }
    if (ev.target === $('#modal')) closeDetail()
  })
  $('#modalClose').addEventListener('click', closeDetail)
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeDetail() })
  $('#search').addEventListener('input', (ev) => { state.query = ev.target.value; render() })
  $('#refreshBtn').addEventListener('click', async () => {
    try { await post('api/refresh', {}); await reload(); toast('目录已刷新') }
    catch (e) { toast(`刷新失败：${e.message}`, true) }
  })

  /* 拖动排序（已安装区）：dragover 定位插入点，drop 提交新顺序。 */
  const grid = $('#installedGrid')
  grid.addEventListener('dragstart', (ev) => {
    const card = ev.target.closest('.card')
    if (!card) return
    state.dragId = card.dataset.id
    card.classList.add('dragging')
    ev.dataTransfer.effectAllowed = 'move'
    ev.dataTransfer.setData('text/plain', state.dragId)
  })
  grid.addEventListener('dragend', () => {
    state.dragId = null
    grid.querySelectorAll('.card').forEach((c) => c.classList.remove('dragging', 'drop-target'))
  })
  grid.addEventListener('dragover', (ev) => {
    if (!state.dragId) return
    ev.preventDefault()
    const card = ev.target.closest('.card')
    grid.querySelectorAll('.drop-target').forEach((c) => c.classList.remove('drop-target'))
    if (card && card.dataset.id !== state.dragId) card.classList.add('drop-target')
  })
  grid.addEventListener('drop', (ev) => {
    ev.preventDefault()
    if (!state.dragId) return
    const target = ev.target.closest('.card')
    const ids = [...grid.querySelectorAll('.card')].map((c) => c.dataset.id).filter((id) => id !== state.dragId)
    const at = target ? ids.indexOf(target.dataset.id) : ids.length
    ids.splice(at < 0 ? ids.length : at, 0, state.dragId)
    commitOrder(ids)
  })

  /* 拖动排序（主区展示墙）：与已安装区同实现风格，提交 wallOrder。 */
  const wallGrid = $('#wallGrid')
  wallGrid.addEventListener('dragstart', (ev) => {
    const card = ev.target.closest('.card')
    if (!card) return
    state.wallDragId = card.dataset.id
    card.classList.add('dragging')
    ev.dataTransfer.effectAllowed = 'move'
    ev.dataTransfer.setData('text/plain', state.wallDragId)
  })
  wallGrid.addEventListener('dragend', () => {
    state.wallDragId = null
    wallGrid.querySelectorAll('.card').forEach((c) => c.classList.remove('dragging', 'drop-target'))
  })
  wallGrid.addEventListener('dragover', (ev) => {
    if (!state.wallDragId) return
    ev.preventDefault()
    const card = ev.target.closest('.card')
    wallGrid.querySelectorAll('.drop-target').forEach((c) => c.classList.remove('drop-target'))
    if (card && card.dataset.id !== state.wallDragId) card.classList.add('drop-target')
  })
  wallGrid.addEventListener('drop', (ev) => {
    ev.preventDefault()
    if (!state.wallDragId) return
    const target = ev.target.closest('.card')
    const ids = [...wallGrid.querySelectorAll('.card')].map((c) => c.dataset.id).filter((id) => id !== state.wallDragId)
    const at = target ? ids.indexOf(target.dataset.id) : ids.length
    ids.splice(at < 0 ? ids.length : at, 0, state.wallDragId)
    commitWallOrder(ids)
  })

  /* ---------- 生命周期与实时轮询 ---------- */
  function startPolling() {
    stopPolling()
    state.polling = setInterval(async () => {
      try {
        const snap = await api('api/state')
        const json = JSON.stringify({ installed: snap.installed, order: snap.order, wallOrder: snap.wallOrder, wallHidden: snap.wallHidden })
        if (json !== state.lastStateJson) await reload()
      } catch { /* 轮询失败静默，下一轮再试 */ }
    }, 8000)
  }
  function stopPolling() { if (state.polling) { clearInterval(state.polling); state.polling = null } }

  if (window.CapyclawVisibility?.attach) {
    window.CapyclawVisibility.attach({
      /* 形参是 state 字符串（'foreground'|'background'|'hidden'|'detached'），不是 boolean：
       * 当 boolean 用时 hidden/detached 恒 truthy，轮询永不停。 */
      onVisibility: (visState) => {
        /* 只负责轮询开关：取数/重绘由 rehydrate 与启动流程负责（避免与 rehydrate 重复 reload）。 */
        if (visState === 'foreground' || visState === 'background') startPolling()
        else stopPolling()
      },
      suspendRender: () => stopPolling(),
      resumeRender: () => startPolling(),
      rehydrate: () => { reload().catch(() => {}); loadWall() },
    })
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopPolling()
    else { reload().catch(() => {}); startPolling(); loadWall() }
  })

  /* 舞台 retarget：同工作台换会话不重载 iframe，只 postMessage。
   * 必须立刻回 ack（父侧 600ms 无 ack 硬重载），再按新会话重取清单。 */
  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin) return
    const d = e.data
    if (!d || d.type !== 'capyclaw:workbench:session') return
    state.sid = String(d.sid || '')
    if (e.source && typeof e.source.postMessage === 'function') {
      e.source.postMessage({ type: 'capyclaw:workbench:session-ack', sid: state.sid }, location.origin)
    }
    loadWall()
  })

  reload().then(loadWall).then(startPolling).catch((e) => toast(`加载失败：${e.message}`, true))
})()
