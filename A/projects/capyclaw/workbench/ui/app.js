/* CapyClaw 子会话工作台 UI。控制面与呈现面分离：工具/HTTP 同一接口，模式只是呈现层状态。 */
(function () {
  const $ = (s, r) => (r || document).querySelector(s)
  const $$ = (s, r) => [...(r || document).querySelectorAll(s)]
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  let CFG = { guiUrl: '/', mountPath: '/capyclaw/capyclaw', available: {} }

  if (window.CapyclawEmbed) window.CapyclawEmbed.setSuite('capyclaw')
  const emit = (kind, payload) => { try { window.CapyclawEmbed && window.CapyclawEmbed.sendEvent({ kind, suite: 'capyclaw', at: Date.now(), ...payload }) } catch {} }

  function toast(msg, isErr) {
    const t = $('#toast'); t.textContent = msg; t.className = 'toast show' + (isErr ? ' err' : '')
    clearTimeout(t._h); t._h = setTimeout(() => { t.className = 'toast' }, 2600)
  }
  async function api(method, url, body) {
    const opt = { method, headers: {} }
    if (body !== undefined) { opt.headers['content-type'] = 'application/json'; opt.body = JSON.stringify(body) }
    const res = await fetch(url, opt)
    let data = {}; try { data = await res.json() } catch {}
    if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status))
    return data
  }

  // ---- 配置 / 可用性 ----
  async function loadConfig() {
    try {
      CFG = await api('GET', './api/config')
      $('#gui').src = CFG.guiUrl || '/'
      $('#gui-open').href = CFG.guiUrl || '/'
      const a = CFG.available || {}
      const on = a.sessionController
      const pill = $('#avail'); pill.textContent = on ? '会话服务可用' : '会话服务不可用'
      pill.className = 'pill ' + (on ? 'ok' : 'bad')
    } catch (e) { toast('配置加载失败：' + e.message, true) }
  }

  // ---- 子会话 ----
  async function loadSessions() {
    const box = $('#session-list')
    try {
      const { items } = await api('GET', './api/sessions')
      if (!items.length) { box.innerHTML = '<div class="empty">还没有子会话。创建一个，让 AI 在同一宿主里替你干活。</div>'; return }
      box.innerHTML = items.map((s) => {
        const id = esc(s.sessionId || s.id)
        return `<div class="session ${s.closed ? 'closed' : ''}" data-id="${id}">
          <div class="s-title"><span>${esc(s.title || '子会话')}</span>${s.closed ? '<span class="pill">已关闭</span>' : ''}</div>
          <div class="s-id">${id}</div>
          <div class="s-prompt"><input placeholder="下发指令…" data-act="prompt-input"><button class="btn small" data-act="send">发送</button></div>
          <div class="s-actions">
            <button class="btn small" data-act="transcript">转录</button>
            <button class="btn small" data-act="close">关闭</button>
          </div>
          <details hidden><pre class="code" data-out></pre></details>
        </div>`
      }).join('')
    } catch (e) { box.innerHTML = '<div class="empty">加载失败：' + esc(e.message) + '</div>' }
  }

  $('#create-form').addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const f = ev.target
    const body = { title: f.title.value.trim() || undefined, cwd: f.cwd.value.trim() || undefined, prompt: f.prompt.value.trim() || undefined }
    try {
      const r = await api('POST', './api/sessions', body)
      toast('已创建 ' + r.sessionId.slice(0, 8)); emit('result', { action: 'session.open', sessionId: r.sessionId })
      f.reset(); await loadSessions()
    } catch (e) { toast('创建失败：' + e.message, true); emit('error', { action: 'session.open', message: e.message }) }
  })

  $('#session-list').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-act]'); if (!btn) return
    const card = btn.closest('.session'); const id = card.dataset.id; const act = btn.dataset.act
    try {
      if (act === 'send') {
        const input = $('[data-act="prompt-input"]', card); const text = input.value.trim()
        if (!text) return toast('先写指令', true)
        const r = await api('POST', './api/sessions/prompt', { sessionId: id, text })
        input.value = ''; toast(r.accepted ? '已下发' : '已排队'); emit('progress', { action: 'session.prompt', sessionId: id })
      } else if (act === 'transcript') {
        const det = $('details', card); const out = $('[data-out]', card)
        const r = await api('GET', './api/sessions/transcript?sessionId=' + encodeURIComponent(id))
        out.textContent = JSON.stringify(r.transcript, null, 2); det.hidden = false
      } else if (act === 'close') {
        await api('POST', './api/sessions/close', { sessionId: id })
        toast('已关闭'); emit('result', { action: 'session.close', sessionId: id }); await loadSessions()
      }
    } catch (e) { toast(e.message, true); emit('error', { action: act, sessionId: id, message: e.message }) }
  })

  // ---- 设置 ----
  $('#settings-load').addEventListener('click', async () => {
    try { const r = await api('GET', './api/settings'); $('#settings-view').textContent = JSON.stringify(r.settings, null, 2) }
    catch (e) { toast('读取失败：' + e.message, true) }
  })
  $('#settings-form').addEventListener('submit', async (ev) => {
    ev.preventDefault(); const f = ev.target
    let patch; try { patch = JSON.parse(f.patch.value || '{}') } catch { return toast('patch 不是合法 JSON', true) }
    if (!confirm('设置更新为高风险操作，确认提交？')) return
    try {
      const r = await api('POST', './api/settings', { ns: f.ns.value.trim(), patch })
      $('#settings-view').textContent = JSON.stringify(r.value, null, 2)
      toast('设置已更新'); emit('result', { action: 'settings.set', ns: f.ns.value.trim() })
    } catch (e) { toast('更新失败：' + e.message, true); emit('error', { action: 'settings.set', message: e.message }) }
  })

  // ---- tabs / refresh ----
  $$('.tab').forEach((t) => t.addEventListener('click', () => {
    $$('.tab').forEach((x) => x.classList.toggle('active', x === t))
    $$('.tabpane').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + t.dataset.tab))
  }))
  $('#refresh').addEventListener('click', loadSessions)

  loadConfig().then(loadSessions)
})()
