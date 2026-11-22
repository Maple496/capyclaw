/* Conductor 编排工作台 UI：会话级闸/事件视图。控制面与呈现面分离（标准 §C.7）。 */
(function () {
  const $ = (s, r) => (r || document).querySelector(s)
  const $$ = (s, r) => [...(r || document).querySelectorAll(s)]
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  let current = null      // 当前选中的 planId
  let cursor = 0          // 事件游标
  let pollTimer = null

  if (window.CapyclawEmbed) window.CapyclawEmbed.setSuite('conductor')
  const emit = (kind, payload) => { try { window.CapyclawEmbed && window.CapyclawEmbed.sendEvent({ kind, suite: 'conductor', at: Date.now(), ...payload }) } catch {} }

  function toast(msg, isErr) {
    const t = $('#toast'); t.textContent = msg; t.className = 'toast show' + (isErr ? ' err' : '')
    clearTimeout(t._h); t._h = setTimeout(() => { t.className = 'toast' }, 2800)
  }
  async function api(method, url, body) {
    const opt = { method, headers: {} }
    if (body !== undefined) { opt.headers['content-type'] = 'application/json'; opt.body = JSON.stringify(body) }
    const res = await fetch(url, opt)
    let data = {}; try { data = await res.json() } catch {}
    if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status))
    return data
  }
  const statusPill = (s) => {
    const cls = { done: 'ok', gated: 'gated', login: 'warn', error: 'bad', running: 'ok' }[s] || ''
    return `<span class="pill ${cls}">${esc(s)}</span>`
  }
  const stepCap = (spec) => spec.name || spec.capability || spec.produces || '?'

  async function loadConfig() {
    try {
      const cfg = await api('GET', './api/config')
      const p = $('#persist'); p.textContent = cfg.persisted ? '计划已作品化' : '内存模式'
      p.className = 'pill ' + (cfg.persisted ? 'ok' : '')
    } catch (e) { toast('配置加载失败：' + e.message, true) }
  }

  async function loadPlans() {
    const box = $('#plan-list')
    try {
      const { items } = await api('GET', './api/plans')
      if (!items.length) { box.innerHTML = '<div class="empty">还没有计划</div>'; return }
      box.innerHTML = items.map((p) => `<div class="plan-item ${p.planId === current ? 'active' : ''}" data-id="${esc(p.planId)}">
        <div class="t"><span>${esc(p.title)}</span>${statusPill(p.status)}</div>
        <div class="id">${esc(p.planId)} · ${p.steps.length} 步</div>
      </div>`).join('')
    } catch (e) { box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>' }
  }

  function renderStep(s) {
    const gateBox = s.status === 'gated' ? `<div class="gate-box">
      <div class="why">⛔ 确认闸：${esc(s.gate?.capability || stepCap(s.spec))}（风险 ${esc(s.gate?.risk || 'high')}）——执行前需要你确认。</div>
      ${s.spec.preview ? `<div class="preview">预览：${esc(s.spec.preview)}</div>` : ''}
      <div class="gate-actions">
        <button class="btn small approve" data-act="approve" data-step="${esc(s.stepId)}">接受并执行</button>
        <button class="btn small reject" data-act="reject" data-step="${esc(s.stepId)}">拒绝</button>
      </div></div>` : ''
    const loginBox = s.status === 'login' ? `<div class="gate-box"><div class="why">🔑 需要登录态：${esc(s.error || '')}。登录后重跑该步。</div>
      <div class="gate-actions"><button class="btn small" data-act="rerun" data-step="${esc(s.stepId)}">我已登录，重跑</button></div></div>` : ''
    const result = s.result ? `<pre>${esc(JSON.stringify(s.result, null, 2))}</pre>` : ''
    const err = s.status === 'error' && s.error ? `<div class="err">${esc(s.error)}</div>` : ''
    return `<div class="step">
      <div class="head"><span class="cap">${esc(stepCap(s.spec))}</span>${statusPill(s.status)}</div>
      ${s.spec.preview ? `<div class="preview">${esc(s.spec.preview)}</div>` : ''}
      ${gateBox}${loginBox}${err}${result}
    </div>`
  }

  async function loadDetail() {
    const box = $('#plan-detail')
    if (!current) { box.innerHTML = '<div class="empty">选择或创建一个计划。高风险步骤会停在确认闸，等你点头才执行。</div>'; return }
    try {
      const { plan } = await api('GET', './api/plan?planId=' + encodeURIComponent(current))
      const canRun = ['pending', 'gated', 'login', 'error'].includes(plan.status)
      box.innerHTML = `<h2>${esc(plan.title)} ${statusPill(plan.status)}</h2>
        <div class="meta">${esc(plan.planId)} · 会话 ${esc(plan.sessionId || '—')} · ${plan.steps.length} 步</div>
        <div style="margin-bottom:12px"><button class="btn small" id="run-plan" ${canRun ? '' : 'disabled'}>▶ 执行计划</button></div>
        ${plan.steps.map(renderStep).join('')}`
      $('#run-plan')?.addEventListener('click', async () => {
        try {
          const r = await api('POST', './api/plans/run', { planId: current })
          const dec = r.decision || r.results?.[r.results.length - 1]?.decision
          toast(dec === 'confirm' ? '停在确认闸' : dec === 'login' ? '等待登录' : dec === 'error' ? '执行出错' : '执行完成')
          emit('progress', { planId: current }); await refresh()
        }
        catch (e) { toast(e.message, true) }
      })
    } catch (e) { box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>' }
  }

  async function loadEvents() {
    if (!current) return
    try {
      const r = await api('GET', `./api/events?planId=${encodeURIComponent(current)}&since=${cursor}`)
      cursor = r.cursor
      const box = $('#events')
      for (const ev of r.events) {
        const msg = ev.payload?.message || (ev.payload?.result ? '结果已返回' : '') || ev.kind
        const div = document.createElement('div')
        div.className = 'ev'
        div.innerHTML = `<span class="k ${esc(ev.kind)}">${esc(ev.kind)}</span><span class="msg">${esc(msg)}${ev.capability ? ' · ' + esc(ev.capability) : ''}</span><span class="at">${new Date(ev.at).toLocaleTimeString()}</span>`
        box.appendChild(div)
        if (ev.kind === 'confirm') emit('confirm', { planId: current, stepId: ev.stepId, capability: ev.capability, gate: ev.payload?.gate })
      }
      if (r.events.length) box.scrollTop = box.scrollHeight
    } catch { /* 轮询失败静默 */ }
  }

  async function refresh() { await loadPlans(); await loadDetail(); await loadEvents() }

  // ---- 交互 ----
  $('#plan-list').addEventListener('click', (ev) => {
    const item = ev.target.closest('.plan-item'); if (!item) return
    current = item.dataset.id; cursor = 0; $('#events').innerHTML = '<h4>事件流</h4>'
    refresh()
  })

  $('#plan-detail').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-act]'); if (!btn || !current) return
    const stepId = btn.dataset.step; const act = btn.dataset.act
    try {
      if (act === 'approve' || act === 'reject') {
        const r = await api('POST', './api/plans/gate', { planId: current, stepId, action: act })
        toast(act === 'approve' ? '已授权并续跑' : '已拒绝该步')
        emit(act === 'approve' ? 'result' : 'progress', { planId: current, stepId, action: act })
      } else if (act === 'rerun') {
        await api('POST', './api/plans/run', { planId: current, stepId, authenticated: true })
        toast('已重跑')
      }
      await refresh()
    } catch (e) { toast(e.message, true); emit('error', { planId: current, stepId, message: e.message }) }
  })

  $('#plan-form').addEventListener('submit', async (ev) => {
    ev.preventDefault(); const f = ev.target
    let steps; try { steps = JSON.parse(f.steps.value || '[]') } catch { return toast('steps 不是合法 JSON', true) }
    try {
      const r = await api('POST', './api/plans', { title: f.title.value.trim() || undefined, steps })
      current = r.plan.planId; cursor = 0; $('#events').innerHTML = '<h4>事件流</h4>'
      f.reset(); toast('计划已创建'); emit('result', { action: 'plan.create', planId: current })
      await refresh()
    } catch (e) { toast('创建失败：' + e.message, true) }
  })

  $('#spawn-form').addEventListener('submit', async (ev) => {
    ev.preventDefault(); const f = ev.target
    try {
      const r = await api('POST', './api/spawn', { title: f.title.value.trim() || undefined, cwd: f.cwd.value.trim() || undefined, prompt: f.prompt.value.trim() })
      $('#spawn-result').innerHTML = `<div class="card"><h3>子会话已发起</h3><div class="id">${esc(r.sessionId || '')}</div><div class="hint">via ${esc(r.via || '')}（${esc(r.suite || '')}）</div></div>`
      toast('子会话已发起'); emit('result', { action: 'subsession.spawn', sessionId: r.sessionId })
      f.reset()
    } catch (e) { toast('发起失败：' + e.message, true); emit('error', { action: 'subsession.spawn', message: e.message }) }
  })

  $$('.tab').forEach((t) => t.addEventListener('click', () => {
    $$('.tab').forEach((x) => x.classList.toggle('active', x === t))
    $$('.tabpane').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + t.dataset.tab))
  }))
  $('#refresh').addEventListener('click', refresh)

  loadConfig().then(refresh)
  pollTimer = setInterval(() => { loadEvents(); if (current) loadDetail() }, 2500)
  window.addEventListener('beforeunload', () => clearInterval(pollTimer))
})()
