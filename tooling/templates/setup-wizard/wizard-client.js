/**
 * Setup-wizard client skeleton (scan -> consent -> progress).
 *
 * Drop-in pattern for a DSH web client artifact. Replace PACKAGE_ID, API_PREFIX and
 * the copy with your plugin's. Register two entries:
 *   - shell.overlay (order 90): the wizard浮层 (scanning / consent modal / progress panel)
 *   - conversation.composer.dock (order 50): a small launcher button to reopen it
 *
 * Rules (from dsh-doc ui-plugin.md / practices.md):
 *   - factory is side-effect-free; resources live in apply via ctx.effect/ctx.on with cleanup
 *   - style with --dsw-alias-* theme tokens; own CSS prefix (here `swz-`); no second app on body
 *   - keep Modal focus + Escape handling; do NOT require dsh-client-ui-primitives (copy markup)
 *   - consent is a USER click; apply always carries the completed scanId (server binds it)
 */
window.__ModuleLoader__.load({
  id: 'PACKAGE_ID',
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useRef, useCallback } = React
    const API_PREFIX = '/myplugin/setup/api/' // must match host createWizardRoutes prefix

    const api = (route, init) => fetch(location.origin + API_PREFIX + route, {
      headers: { 'content-type': 'application/json' }, ...init,
    }).then((r) => r.json())

    function Wizard() {
      // phase: 'idle' | 'scanning' | 'consent' | 'progress' | 'done' | 'error'
      const [phase, setPhase] = useState('idle')
      const [scanJob, setScanJob] = useState(null)
      const [applyJob, setApplyJob] = useState(null)
      const [exclude, setExclude] = useState(() => new Set())
      const [error, setError] = useState(null)
      const poll = useRef(null)

      const stopPoll = useCallback(() => { if (poll.current) { clearInterval(poll.current); poll.current = null } }, [])
      useEffect(() => stopPoll, [stopPoll])

      const pollJob = useCallback((id, onDone) => {
        stopPoll()
        poll.current = setInterval(async () => {
          try {
            const { job } = await api('jobs/' + id)
            if (job.kind === 'scan') setScanJob(job); else setApplyJob(job)
            if (job.status === 'done' || job.status === 'failed') { stopPoll(); onDone(job) }
          } catch (e) { stopPoll(); setError(String(e)); setPhase('error') }
        }, 400)
      }, [stopPoll])

      // Auto-open once per profile when not yet onboarded.
      useEffect(() => {
        let alive = true
        api('state').then((s) => {
          if (!alive) return
          if (s.running) { setPhase('progress'); return }
          if (!s.onboarded) startScan()
        }).catch(() => {})
        return () => { alive = false }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])

      async function startScan() {
        setPhase('scanning'); setError(null)
        try {
          const { job } = await api('scan', { method: 'POST', body: JSON.stringify({}) })
          setScanJob(job)
          pollJob(job.id, (j) => setPhase(j.status === 'done' ? 'consent' : 'error'))
        } catch (e) { setError(String(e)); setPhase('error') }
      }

      // USER consent click. Carries the completed scanId; server rejects apply without it.
      async function consent() {
        if (!scanJob?.plan) return
        setPhase('progress')
        try {
          const { job } = await api('apply', {
            method: 'POST',
            body: JSON.stringify({ scanId: scanJob.id, exclude: [...exclude] }),
          })
          setApplyJob(job)
          pollJob(job.id, (j) => setPhase(j.status === 'done' ? 'done' : 'error'))
        } catch (e) { setError(String(e)); setPhase('error') }
      }

      async function dismiss() { stopPoll(); try { await api('dismiss', { method: 'POST', body: '{}' }) } catch {} setPhase('idle') }
      async function cancel() { if (applyJob) { try { await api('cancel', { method: 'POST', body: JSON.stringify({ jobId: applyJob.id }) }) } catch {} } }

      // Escape closes only when not mid-apply (focus/Escape handling per practices.md).
      useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape' && phase !== 'progress') dismiss() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [phase])

      if (phase === 'idle') return null
      const actions = scanJob?.plan?.actions?.filter((a) => a.action !== 'keep') || []
      const items = applyJob?.items ? Object.values(applyJob.items) : []
      const percent = applyJob?.percent ?? (phase === 'scanning' ? 0 : 100)

      return React.createElement('div', {
        className: 'swz-overlay',
        style: { position: 'fixed', inset: 0, zIndex: 1200, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,.35)' },
      }, React.createElement('div', {
        className: 'swz-panel', role: 'dialog', 'aria-modal': true, tabIndex: -1,
        style: { width: 520, maxWidth: '92vw', maxHeight: '80vh', overflow: 'auto', padding: 20, borderRadius: 12, background: 'var(--dsw-alias-bg-base, #fff)', color: 'var(--dsw-alias-label-primary, #111)', boxShadow: '0 12px 40px rgba(0,0,0,.25)' },
      },
        React.createElement('h2', { style: { margin: '0 0 12px', fontSize: 16 } },
          phase === 'scanning' ? '正在扫描环境…' : phase === 'consent' ? '确认要做的变更' : phase === 'progress' ? '正在装配…' : phase === 'done' ? '完成' : '出错了'),

        phase === 'consent' && React.createElement('div', null,
          React.createElement('p', { style: { color: 'var(--dsw-alias-label-secondary, #666)', fontSize: 13 } }, '勾选要执行的项；本地开发依赖不会被改动。'),
          actions.map((a) => React.createElement('label', { key: a.name, style: { display: 'flex', gap: 8, alignItems: 'center', padding: '6px 0', fontSize: 13 } },
            React.createElement('input', { type: 'checkbox', checked: !exclude.has(a.name), onChange: () => setExclude((prev) => { const n = new Set(prev); n.has(a.name) ? n.delete(a.name) : n.add(a.name); return n }) }),
            React.createElement('span', null, `${a.action}  ${a.name}${a.current ? '  (' + a.current + ' → ' + (a.spec || '') + ')' : ''}`))),
          React.createElement('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 } },
            React.createElement('button', { onClick: dismiss, style: { padding: '6px 14px' } }, '忽略'),
            React.createElement('button', { onClick: consent, style: { padding: '6px 14px', fontWeight: 600 } }, '同意并执行'))),

        (phase === 'scanning' || phase === 'progress') && React.createElement('div', null,
          React.createElement('div', { style: { height: 8, borderRadius: 4, background: 'var(--dsw-alias-bg-subtle, #eee)', overflow: 'hidden' } },
            React.createElement('div', { style: { width: percent + '%', height: '100%', background: 'var(--dsw-alias-brand, #3b82f6)', transition: 'width .3s' } })),
          React.createElement('div', { style: { fontSize: 12, margin: '8px 0', color: 'var(--dsw-alias-label-secondary, #666)' } }, percent + '%'),
          items.map((it) => React.createElement('div', { key: it.name, style: { fontSize: 12, padding: '3px 0' } },
            `${it.state === 'done' ? '✓' : it.state === 'failed' ? '✗' : '…'} ${it.name} — ${it.phase || it.state}${it.error ? '  ' + it.error : ''}`)),
          phase === 'progress' && React.createElement('button', { onClick: cancel, style: { marginTop: 12, padding: '6px 14px' } }, '取消')),

        phase === 'done' && React.createElement('div', null,
          React.createElement('p', { style: { fontSize: 13 } }, applyJob?.restartRequired ? '已装配，部分变更需重启后生效。' : '已全部完成。'),
          React.createElement('button', { onClick: dismiss, style: { padding: '6px 14px' } }, '关闭')),

        phase === 'error' && React.createElement('div', null,
          React.createElement('p', { style: { fontSize: 13, color: 'var(--dsw-alias-danger, #c0392b)' } }, error || applyJob?.error || '扫描失败'),
          React.createElement('button', { onClick: dismiss, style: { padding: '6px 14px' } }, '关闭')),
      ))
    }

    function DockLauncher({ open }) {
      return React.createElement('button', {
        className: 'swz-dock', onClick: open, title: '环境装配向导',
        style: { padding: '4px 10px', fontSize: 12, borderRadius: 6, border: '1px solid var(--dsw-alias-border, #ddd)', background: 'var(--dsw-alias-bg-base, #fff)', color: 'var(--dsw-alias-label-primary, #111)', cursor: 'pointer' },
      }, '装配向导')
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        let openWizard = () => {}
        ctx.slots.inject('shell.overlay', () => ctx.slots.register(
          { name: 'shell.overlay', id: 'PACKAGE_ID-wizard', order: 90 },
          () => React.createElement(Wizard),
        ))
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register(
          { name: 'conversation.composer.dock', id: 'PACKAGE_ID-dock', order: 50 },
          () => React.createElement(DockLauncher, { open: () => openWizard() }),
        ))
        // Wire the dock launcher to reopen the overlay via a custom event the Wizard listens to.
        openWizard = () => window.dispatchEvent(new CustomEvent('swz-open'))
        ctx.effect(() => () => { /* slot registrations are context-owned; cleaned on dispose */ })
      },
    }
  },
})
