/**
 * 应用商店 UI：单一应用网格（搜索/标签过滤）+ 详情卡 + 安装/卸载预览确认。
 * 数据面与 AI 工具面同源：/api/catalog、/api/state、/api/install-preview、/api/uninstall-preview、
 * /api/install、/api/uninstall、/api/app-data、/api/purge-data、/api/refresh、/api/view。
 * 只展示服务器给的真实数据：缺字段显示「—」，不编造数字；是否安装只看服务端给的 app.installed。
 * 卡片与详情底部共用同一按钮规则：已安装 →「卸载」；未安装 →「安装」（没有可安装包时禁用并显示「暂无可安装包」）。
 * 生命周期走内核 visibility.js（CapyclawVisibility），隐藏时停轮询、回前台 rehydrate。
 */
(() => {
  const $ = (sel) => document.querySelector(sel)
  const state = { apps: [], query: '', tag: '', lastStateJson: '', polling: null }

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
  /* 权限 chip：p 为字符串 id 或 {id,title,risk}；risk 高/中/低/未知用颜色区分，id 放 title 做 tooltip。 */
  const RISK_LABEL = { high: '高', medium: '中', low: '低', unknown: '?' }
  const permChip = (p) => {
    if (p == null) return ''
    const id = typeof p === 'string' ? p : (p.id || '')
    const title = (typeof p === 'object' && p.title) || id
    const risk = (typeof p === 'object' && p.risk) || 'unknown'
    return `<span class="perm risk-${esc(risk)}" title="${esc(id)}">${esc(title)}<i>${RISK_LABEL[risk] || '?'}</i></span>`
  }
  const permChips = (list) => (Array.isArray(list) ? list : []).map(permChip).join('')
  /* install-label:start —— 安装方式文案（可单测纯函数：test/ui-install-label.test.mjs 按标记提取本段进 vm）。
   * 目录条目有可安装包（install.tarball / install.file）→ 可安装；没有 →「暂无可安装包」（按钮禁用，appstore_install 返回 NO_PACKAGE）。
   * 卡片按钮只显示「安装」或「暂无可安装包」；没有模拟安装。 */
  const isCloud = (app) => app?.install?.backend === 'capyclaw-url' || app?.installRecord?.backend === 'capyclaw-url'
  const hasTarball = (app) => !!(app?.install?.tarball || app?.install?.file)
  const installLabel = (app) => (hasTarball(app)
    ? `云端安装 · v${app.version || ''}`
    : '暂无可安装包')
  /* install-label:end */
  /* install-state-label:start —— 安装状态与数字格式化（可单测纯函数：test/ui-install-label.test.mjs）。
   * installState 只由服务器按 profile 推导：enabled/disabled/broken/not-installed/unknown。
   * 卡片与详情只按服务端 app.installed 分流出「安装/卸载」按钮；不从 installRecord 或 /api/state 二次推断已安装。 */
  const INSTALL_STATE_LABEL = { enabled: '已启用', 'pending-restart': '已启用（待重启）', disabled: '已停用', broken: '损坏', 'not-installed': '未安装', unknown: '未知' }
  const INSTALL_STATE_CLASS = { enabled: 'ok', 'pending-restart': 'pending', disabled: 'off', broken: 'bad' }
  const INSTALL_STATE_HINT = {
    enabled: 'bundle 在 profile 启用列表里，且包已装进 node_modules。',
    'pending-restart': 'bundle 在 profile 启用列表里且包已装；正在运行的是旧版本，重启 DSH 后加载新版本。',
    disabled: '包在 profile 里，但 bundle 不在启用列表：请到插件管理里启用（商店不提供启用按钮）。',
    broken: 'bundle 在启用列表里，但 node_modules 里没有这个包：请重新安装。',
    'not-installed': 'profile 里没有这个包。',
    unknown: '读不到 profile，无法判断安装状态。',
  }
  const installStateLabel = (app) => INSTALL_STATE_LABEL[app?.installState] || '未知'
  const installStateHint = (app) => INSTALL_STATE_HINT[app?.installState] || INSTALL_STATE_HINT.unknown
  const installStateClass = (app) => INSTALL_STATE_CLASS[app?.installState] || ''
  /* 缺字段显示「—」，不显示 0 或占位假数。 */
  const fmtNum = (n) => (n === null || n === undefined || n === '' || !Number.isFinite(Number(n)) ? '—' : Number(n).toLocaleString())
  const fmtSize = (size) => {
    const packed = typeof size === 'number' ? size : size?.packed
    return Number.isFinite(Number(packed)) && packed !== null && packed !== undefined && Number(packed) >= 0 ? fmtBytes(packed) : '—'
  }
  const fmtDate = (iso) => {
    if (!iso) return '—'
    const d = new Date(iso)
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleDateString()
  }
  /* install-state-label:end */
  const api = async (path, opts) => {
    const res = await fetch(path, opts)
    const body = await res.json().catch(() => ({}))
    if (!res.ok || body.ok === false) {
      /* 把服务端的诊断字段一并挂到 Error 上：retryable / remedy / restored / rollback / stderrTail / diagnosticsLog / op / phase。 */
      const err = new Error(body.error || `HTTP ${res.status}`)
      for (const k of ['code', 'retryable', 'remedy', 'restored', 'rollback', 'stderrTail', 'diagnosticsLog', 'consistency', 'op', 'phase', 'verify', 'pnpmMayStillRun']) if (body[k] !== undefined) err[k] = body[k]
      throw err
    }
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
  /* fmtBytes 是纯函数：install-state-label 段在 vm 里单测时需要它，这里保持无外部依赖。 */
  function fmtBytes(n) {
    const b = Number(n) || 0
    if (b < 1024) return `${b} B`
    const units = ['KB', 'MB', 'GB', 'TB']
    let v = b / 1024
    let i = 0
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
    return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
  }

  function fmtTime(iso) {
    if (!iso) return '—'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return String(iso)
    return d.toLocaleString()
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

  /* ---------- 渲染（唯一应用网格） ---------- */
  function cardHtml(app) {
    const installed = app.installed === true
    const tags = (app.tags || []).slice(0, 3).map((t) => `<span class="chip">${esc(t)}</span>`).join('')
    const installable = hasTarball(app)
    const action = installed
      ? `<button class="btn danger" data-act="uninstall" data-id="${esc(app.id)}">卸载</button>`
      : `<button class="btn primary" data-act="install" data-id="${esc(app.id)}" ${installable ? '' : 'disabled'}>${installable ? '安装' : '暂无可安装包'}</button>`
    /* 卡片 meta：下载量、浏览量、包大小（packed）——只展示目录给的真实数字，缺字段「—」。没有评分。 */
    const meta = `<div class="meta"><span title="下载量">⬇ ${fmtNum(app.downloads)}</span><span title="浏览量">👁 ${fmtNum(app.views)}</span><span title="包大小（压缩后）">${fmtSize(app.size)}</span></div>`
    return `<article class="card" data-id="${esc(app.id)}">
      <div class="card-head">
        <div class="icon" style="background:${esc(app.color || '#5b9bd5')}">${esc(app.icon || '📦')}</div>
        <div><div class="card-title">${esc(app.name)}<span class="card-ver">v${esc(app.version)}</span></div>
        <div class="detail-sub">${esc(app.author || '')}</div></div>
      </div>
      <p class="tagline">${esc(app.tagline)}</p>
      <div class="chips">${tags}</div>
      ${meta}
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
    $('#catalogGrid').innerHTML = list.map((a) => cardHtml(a)).join('')
    $('#empty').hidden = list.length > 0
    renderTags()
  }

  function renderTags() {
    const tags = [...new Set(state.apps.flatMap((a) => a.tags || []))]
    $('#tags').innerHTML = [`<button class="tag-chip ${state.tag ? '' : 'on'}" data-tag="">全部</button>`]
      .concat(tags.map((t) => `<button class="tag-chip ${state.tag === t ? 'on' : ''}" data-tag="${esc(t)}">${esc(t)}</button>`)).join('')
  }

  /* ---------- 详情 ---------- */
  /* 「数据与安装」区块：只展示目录/服务器给的真实数据，缺字段「—」。 */
  function dataInstallHtml(app) {
    const rec = app.installRecord
    const size = app.size || {}
    const row = (k, v) => `<dt>${esc(k)}</dt><dd>${v}</dd>`
    const unpacked = size.unpacked
    return `<div class="detail-sec"><h3>数据与安装</h3>
        <dl class="kv">
          ${row('版本', esc(app.version || '—'))}
          ${row('发布时间', esc(fmtDate(app.publishedAt)))}
          ${row('包大小', `压缩 ${esc(fmtSize(size))} · 解压 ${esc(unpacked == null || !Number.isFinite(Number(unpacked)) ? '—' : fmtBytes(unpacked))} · ${fmtNum(size.files)} 个文件`)}
          ${row('下载量', esc(fmtNum(app.downloads)))}
          ${row('浏览量', esc(fmtNum(app.views)))}
          ${row('统计时间', esc(fmtDate(app.statsAt)))}
          ${row('统计口径', esc(app.statsMethod || '—'))}
          ${app.engines?.dsh || app.install?.engines?.dsh ? row('要求 DSH 版本', esc(app.engines?.dsh || app.install?.engines?.dsh)) : ''}
          ${app.permissions?.length ? row('权限声明', permChips(app.permissions)) : ''}
          ${app.install?.tarball ? row('套件包', `<code class="tool">${esc(app.install.tarball)}</code>`) : ''}
          ${app.installed && rec ? `${row('安装命令', rec.command ? `<code class="tool">${esc(rec.command)}</code>` : '—')}${row('安装时间', esc(rec.installedAt ? fmtTime(rec.installedAt) : '—'))}${row('写入 profile', rec.profile ? `<code class="tool">${esc(rec.profile)}</code>` : '—')}` : ''}
        </dl>
      </div>`
  }

  async function openDetail(id) {
    const app = state.apps.find((a) => a.id === id)
    if (!app) return
    /* 每次打开详情计一次浏览（服务器记 history；是否匿名上报由服务器配置决定）。失败静默。 */
    post('api/view', { id }).catch(() => {})
    const installed = app.installed === true
    const caps = (app.capabilities || []).map(capChip).join('')
    const tools = (app.tools || []).map((t) => `<code class="tool">${esc(t)}</code>`).join(' ')
    const installable = hasTarball(app)
    const foot = installed
      ? `<button class="btn danger" data-act="uninstall" data-id="${esc(app.id)}">卸载</button>`
      : `<button class="btn primary" data-act="install" data-id="${esc(app.id)}" ${installable ? '' : 'disabled'}>${installable ? '安装' : '暂无可安装包'}</button>`
    $('#modalBody').innerHTML = `
      <div class="detail-head">
        <div class="icon" style="background:${esc(app.color || '#5b9bd5')}">${esc(app.icon || '📦')}</div>
        <div><div class="detail-title">${esc(app.name)} <span class="card-ver">v${esc(app.version)}</span></div>
        <div class="detail-sub">${esc(app.author || '')} · ${esc(app.license || '')} · 发布 ${esc(fmtDate(app.publishedAt))}</div></div>
      </div>
      <div class="detail-intro">${esc(app.intro)}</div>
      <div class="detail-sec"><h3>能力</h3><div class="chips">${caps || '<span class="chip">—</span>'}</div></div>
      <div class="detail-sec"><h3>工具面</h3><div class="chips">${tools || '<span class="chip">—</span>'}</div></div>
      ${dataInstallHtml(app)}
      ${app.installState === 'pending-restart' ? '<div class="detail-intro restart-note">⚠️ profile 里已启用且包已装；本进程加载的可能是旧版本，重启 DSH 后加载新版本。</div>' : ''}
      ${app.installState === 'disabled' ? '<div class="detail-intro restart-note">ℹ️ 包在 profile 里但未启用：请到插件管理里启用。</div>' : ''}
      ${installed ? `<div class="detail-sec" id="storageSec" data-id="${esc(id)}"><h3>存储空间</h3><div class="detail-intro">读取中…</div></div>` : ''}
      <ul class="stages" id="stages" hidden></ul>
      <div class="detail-foot">
        ${foot}
        <button class="btn ghost" data-act="close">关闭</button>
      </div>`
    $('#modal').hidden = false
    /* 存储空间区：与卸载确认模态共用 appData 投影；异步填充，data-id 校验防串页。 */
    if (installed) {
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
    state.lastStateJson = installedStateDigest(snap)
    render()
  }

  async function refreshCatalog() {
    try { await post('api/refresh', {}); await reload(); toast('目录已刷新') }
    catch (e) { toast(`刷新失败：${e.message}`, true) }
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
        for (const w of (res.record?.steps || []).find((x) => x.step === 'preflight')?.warnings || []) stagesEl.insertAdjacentHTML('beforeend', `<li class="warn">⚠ ${esc(w)}</li>`)
        const v = res.record?.verify
        if (v) stagesEl.insertAdjacentHTML('beforeend', `<li class="done">✓ 校验：${esc(v.package || '')}@${esc(v.actualVersion || '—')} 已进启用列表</li>`)
      }
      toast(res.hotEffectConfirmed === true || res.needsRestart === false
        ? `${res.app?.name || id} 安装完成并通过校验：已热生效`
        : `${res.app?.name || id} 安装完成并通过校验：已写入 profile，重启 DSH 后生效`)
      await reload()
      if (inModal) openDetail(id)
    } catch (e) {
      /* 失败原因结构化展示：一句话结论 + 能否重试 + 怎么修 + 是否已回滚 + DSH 原话尾部。 */
      const head = e.code === 'ALREADY_INSTALLED' ? '已经安装过了'
        : e.code === 'OP_IN_PROGRESS' ? `${e.op === 'uninstall' ? '卸载' : '安装'}正在进行中（${e.phase || ''}），请等它结束再试`
        : e.code === 'NO_PACKAGE' ? '该 app 尚未发布安装包（不是安装故障）'
        : `安装失败（${e.code || 'UNKNOWN'}）`
      toast(`${head}：${e.message}`, true)
      if (inModal) {
        stagesEl.hidden = false
        stagesEl.innerHTML = `<li class="fail">✗ ${esc(head)}</li>`
          + (e.retryable === true ? '<li class="warn">↻ 这类失败可以重试</li>' : (e.retryable === false ? '<li class="warn">⚠ 这类失败重试没用，按下面建议处理</li>' : ''))
          + (e.restored || e.rollback?.ok ? '<li class="done">✓ profile 已回滚，没有留下半成品</li>' : '')
          + (e.rollback && !e.rollback.ok ? `<li class="fail">✗ 自动回滚失败：${esc(e.rollback.error || '')}；请重启 DSH 后重试</li>` : '')
          + (e.consistency?.problems?.length ? `<li class="fail">✗ ${esc(e.consistency.problems.join('；'))}</li>` : '')
          + (e.pnpmMayStillRun ? '<li class="warn">⚠ pnpm 可能仍在后台运行：先刷新看状态，不要马上重复安装</li>' : '')
          + (e.remedy ? `<li class="remedy">→ ${esc(e.remedy)}</li>` : '')
          + (e.stderrTail ? `<li class="raw">${esc(e.stderrTail.slice(-800))}</li>` : '')
          + (e.diagnosticsLog ? `<li class="raw">诊断日志：${esc(e.diagnosticsLog)}</li>` : '')
      }
    }
  }

  /* 安装确认：先取预览（包/版本/大小/写入项），渲染出来再让用户点确认；不可安装时禁用确认。 */
  async function confirmInstall(id) {
    const app = state.apps.find((a) => a.id === id)
    let p
    try { p = await api('api/install-preview?id=' + encodeURIComponent(id)) }
    catch (e) { toast(`读取安装预览失败${e.code ? `（${e.code}）` : ''}：${e.message}`, true); return }
    const why = !p.installable
      ? (p.code === 'NO_PACKAGE' ? '目录里没有这个 app 的可安装包，暂不能从商店安装。'
        : p.code === 'ALREADY_INSTALLED' ? '已经安装过了。' : '商店当前没有可用的安装后端。')
      : ''
    const dl = (p.dataDirs || []).length ? `<dt>数据目录</dt><dd>${p.dataDirs.map((d) => `<code class="tool">${esc(d.scope)}:${esc(d.path)}</code>`).join(' ')}</dd>` : ''
    $('#modalBody').innerHTML = `
      <div class="detail-title">安装「${esc(app?.name || id)}」？</div>
      <div class="detail-intro">将调用 DSH 插件管理器（优先，热生效）把套件装进当前 profile；装后校验包版本与启用列表，环境不支持热重载时需重启 DSH 后生效。</div>
      ${why ? `<div class="detail-intro restart-note">${esc(why)}</div>` : ''}
      <dl class="kv">
        <dt>包</dt><dd><code class="tool">${esc(p.package || '—')}</code></dd>
        <dt>版本</dt><dd>${esc(p.version || '—')}</dd>
        <dt>大小</dt><dd>压缩 ${p.bytes == null ? '—' : fmtBytes(p.bytes)} · 解压 ${p.unpacked == null ? '—' : fmtBytes(p.unpacked)}</dd>
        <dt>套件包</dt><dd><code class="tool">${esc(p.tarball || '—')}</code></dd>
        <dt>写入 profile</dt><dd><code class="tool">${esc(p.profile || '—')}</code></dd>
        ${p.engines ? `<dt>要求 DSH</dt><dd>${esc(p.engines.dsh)}${p.engines.running ? `（当前运行 ${esc(p.engines.running)}）` : '（读不到当前版本）'}</dd>` : ''}
        <dt>权限</dt><dd>${p.permissionsDeclared ? permChips(p.permissions) : '<span class="perm-none">未声明</span>'}<span class="perm-note">${esc(p.permissionsNote || (p.permissionsDeclared ? '' : '目录与套件清单都没有声明权限'))}</span></dd>
        <dt>将写入</dt><dd>${(p.writes || []).map((w) => `<code class="tool">${esc(w)}</code>`).join(' ')}</dd>
        ${dl}
      </dl>
      <ul class="stages" id="stages" hidden></ul>
      <div class="detail-foot">
        <button class="btn primary" data-act="install-confirm" data-id="${esc(id)}" ${p.installable ? '' : 'disabled'}>确认安装</button>
        <button class="btn ghost" data-act="close">取消</button>
      </div>`
    $('#modal').hidden = false
  }

  /* 卸载确认：先取卸载预览（依赖者 / 受保护 / 数据目录 / 将移除什么）；受保护时显示原因并禁用确认。 */
  async function confirmDataAction(id, mode) {
    const app = state.apps.find((a) => a.id === id)
    let data
    let p = null
    try {
      if (mode === 'uninstall') p = await api('api/uninstall-preview?id=' + encodeURIComponent(id))
      else data = await api('api/app-data?id=' + encodeURIComponent(id))
    } catch (e) { toast(`读取预览失败${e.code ? `（${e.code}）` : ''}：${e.message}`, true); return }
    if (p) data = { dirs: p.dataDirs || [], totalBytes: p.totalBytes || 0 }
    const dirs = data.dirs || []
    const isUninstall = mode === 'uninstall'
    const name = esc(app?.name || id)
    const deps = (p?.dependents || []).map((d) => `<code class="tool">${esc(d.bundle)}</code>（${esc((d.via || []).join('/'))}）`).join('、')
    const blocked = isUninstall && p?.protected
      ? (p.reason === 'STORE_SELF'
        ? '<div class="detail-intro restart-note">⛔ 应用商店自身受保护，不能卸载。</div>'
        : `<div class="detail-intro restart-note">⛔ 以下已启用的 bundle 依赖 ${esc(p.package || '')}，卸载被拒绝：${deps}。请先卸载或停用这些依赖者。</div>`)
      : ''
    const intro = isUninstall
      ? (p?.hotApply
        ? `卸载将调用 DSH 插件管理器从当前 profile 摘除该套件（移除 ${esc((p?.removes || []).join('、'))}）；支持热重载时立即生效，否则重启 DSH 后生效。`
        : `卸载将从当前 profile 摘除该套件（移除 ${esc((p?.removes || []).join('、'))}）：本地 link 开发包走本地链接卸载，未接入宿主插件管理器时回退 DSH CLI，重启 DSH 后生效。`)
      : '清除数据只删除该 app 清单声明的数据目录，不卸载 app；操作不可恢复。'
    const noDirs = dirs.length ? '' : `<div class="detail-intro">该 app 未声明数据目录，${isUninstall ? '卸载不删任何数据' : '没有可清除的数据'}</div>`
    const checkbox = isUninstall
      ? `<label class="purge-check"><input type="checkbox" id="purgeOnUninstall" ${dirs.length && !blocked ? 'checked' : 'disabled'}>同时删除应用数据（不可恢复）</label>`
      : ''
    $('#modalBody').innerHTML = `
      <div class="detail-title">${isUninstall ? `卸载「${name}」？` : `清除「${name}」的数据？`}</div>
      <div class="detail-intro">${intro}</div>
      ${blocked}
      ${dataDirsHtml(data)}
      ${noDirs}
      ${checkbox}
      <div class="detail-foot">
        <button class="btn danger" data-act="${isUninstall ? 'uninstall-confirm' : 'purge-confirm'}" data-id="${esc(id)}" ${blocked ? 'disabled' : ''}>${isUninstall ? '确认卸载' : '确认清除'}</button>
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
      else toast(`已卸载 ${id}，${res.hotEffectConfirmed === true || res.needsRestart === false ? '已热生效' : '重启 DSH 后生效'}${purgeData ? `，删除数据 ${fmtBytes(res.totalBytes || 0)}` : '；数据保留'}`)
      closeDetail()
      await reload()
    } catch (e) {
      const head = e.code === 'OP_IN_PROGRESS' ? `${e.op === 'install' ? '安装' : '卸载'}正在进行中（${e.phase || ''}），请等它结束再试`
        : `卸载失败（${e.code || 'UNKNOWN'}）`
      toast(`${head}：${e.message}`, true)
      const stagesEl = $('#stages')
      if (stagesEl && !$('#modal').hidden) {
        stagesEl.hidden = false
        stagesEl.innerHTML = `<li class="fail">✗ ${esc(head)}</li>`
          + (e.retryable === true ? '<li class="warn">↻ 这类失败可以重试</li>' : (e.retryable === false ? '<li class="warn">⚠ 这类失败重试没用，按下面建议处理</li>' : ''))
          + (e.restored ? '<li class="done">✓ DSH 已自动回滚 profile</li>' : '')
          + (e.remedy ? `<li class="remedy">→ ${esc(e.remedy)}</li>` : '')
          + (e.stderrTail ? `<li class="raw">${esc(e.stderrTail.slice(-800))}</li>` : '')
          + (e.diagnosticsLog ? `<li class="raw">诊断日志：${esc(e.diagnosticsLog)}</li>` : '')
      }
    }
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

  /* ---------- 事件 ---------- */
  document.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-act]')
    if (btn) {
      const { act, id } = btn.dataset
      if (act === 'detail') openDetail(id)
      else if (act === 'install') confirmInstall(id)
      else if (act === 'install-confirm') doInstall(id)
      else if (act === 'uninstall') confirmDataAction(id, 'uninstall')
      else if (act === 'uninstall-confirm') doUninstall(id)
      else if (act === 'purge-data') confirmDataAction(id, 'purge')
      else if (act === 'purge-confirm') doPurgeData(id)
      else if (act === 'close') closeDetail()
      return
    }
    const chip = ev.target.closest('[data-tag]')
    if (chip) { state.tag = chip.dataset.tag; render(); return }
    if (ev.target === $('#modal')) closeDetail()
  })
  $('#modalClose').addEventListener('click', closeDetail)
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeDetail() })
  $('#search').addEventListener('input', (ev) => { state.query = ev.target.value; render() })
  $('#refreshBtn').addEventListener('click', refreshCatalog)

  /* ---------- 安装状态变化检测（数据真源仍是服务器 /api/state → profile；本地只存基线，不推断） ---------- */
  /* install-state-digest:start — 纯函数，可单测（test/ui-install-label.test.mjs）：
   * 把服务器返回的 installed 投影成比较用的稳定摘要（只取已安装 app id 集合，键序/记录内容不影响）。
   * 本地绝不从它反推任何 app 是否已安装。 */
  const installedStateDigest = (snap) => {
    const value = snap?.['installed']
    return JSON.stringify(value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : [])
  }
  /* install-state-digest:end */

  /* ---------- 生命周期与实时轮询 ---------- */
  function startPolling() {
    stopPolling()
    state.polling = setInterval(async () => {
      try {
        const snap = await api('api/state')
        if (installedStateDigest(snap) !== state.lastStateJson) await reload()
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
      rehydrate: () => { reload().catch(() => {}) },
    })
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopPolling()
    else { reload().catch(() => {}); startPolling() }
  })

  /* 舞台 retarget：同工作台换会话不重载 iframe，只 postMessage。
   * 必须立刻回 ack（父侧 600ms 无 ack 硬重载），再按新会话重取清单。 */
  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin) return
    const d = e.data
    if (!d || d.type !== 'capyclaw:workbench:session') return
    const sid = String(d.sid || '')
    if (e.source && typeof e.source.postMessage === 'function') {
      e.source.postMessage({ type: 'capyclaw:workbench:session-ack', sid }, location.origin)
    }
    reload().catch(() => {})
  })

  reload().then(startPolling).catch((e) => toast(`加载失败：${e.message}`, true))
})()
