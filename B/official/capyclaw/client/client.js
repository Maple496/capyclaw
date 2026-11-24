/* CapyClaw environment setup wizard.
 * Scan -> user consent -> live progress. Rendered in host slots; no external
 * client packages, no DOM outside the component, theme tokens only. */
window.__ModuleLoader__.load({
  id: '@capyclaw/capyclaw',
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useRef, useCallback } = React
    const h = React.createElement
    const API = '/capyclaw/environment/api/'

    const STRINGS = {
      zh: {
        dock: '环境装配', scanning: '正在扫描环境…', scanningHint: '正在识别操作系统并比对当前 profile 与目标环境。',
        consentTitle: '确认环境变更', consentHint: '以下是即将执行的变更。勾选要执行的项目，然后确认。',
        install: '安装', upgrade: '升级', downgrade: '降级', remove: '卸载', keep: '保留', enable: '启用',
        local: '本地开发链接（受保护，不会被替换）', skipped: '跳过', blockers: '无法继续',
        confirm: '同意并安装', cancel: '取消', close: '关闭', dismiss: '暂不设置',
        applying: '正在装配环境…', progress: '进度', done: '环境装配完成', failed: '装配未完全成功',
        restart: '部分变更需要重启 DSH 后生效。', pending: '等待中', installing: '正在下载并安装', updating: '正在升级',
        replacing: '正在替换版本', removing: '正在卸载', enabling: '正在启用', working: '处理中',
        nothing: '当前环境已与目标一致，无需变更。', selectAll: '全选', allowChanges: '允许版本变更',
        error: '错误', retry: '重新扫描', stateDownload: '正在下载并安装',
        manualTitle: '需要手动处理', stopBundle: '停用本配置', stopFailed: '停用失败',
        stopBundleHint: '该插件仍被其他会话/窗口占用，DSH 不允许在运行中卸载/替换。请关闭所有正在使用它的会话（或全部会话）；也可先点“停用本配置”，处理后点“重试”。',
        stopBundleDone: '已在本配置停用。点“重试”继续。',
        registryHint: 'registry 暂时找不到该版本（镜像可能尚未同步）。稍等片刻后点“重试”。',
        restartHint: '需要完全退出 DSH 并重新打开，重启后点“重试”。', retryHint: '点下方“重试”再试一次；若持续失败，请按上方提示处理。',
        retryItem: '重试', blockedManual: '该插件由系统管理，无法在此停用/卸载，无需手动操作。',
        health: '依赖管理', healthTitle: '依赖管理', healthHint: '按依赖清单核对：缺少的安装、版本不符的同步、被停用的全部启用、已启用未运行的拉起。一键修复 = 全部同步版本 + 全部启用（只动清单内依赖）。',
        running: '运行中', notEnabled: '未启用', notInstalled: '缺失', mismatch: '版本不符',
        allRunning: '清单内的依赖都已安装并启用运行。', enableSelected: '启用所选', enableAll: '全部启用',
        enableDone: '启用完成', enableFailed: '部分插件未能启用', enablingTitle: '正在启用插件…',
        back: '返回', cancelAll: '全部取消', blockedHint: '以下插件由系统管理，无法在此启用：', disabledHint: '以下依赖已安装但被停用。一键修复会全部启用；也可以单独启用某个：',
        enableOne: '启用',
        conflictsTitle: '发现冲突依赖', conflictsHint: '以下插件/会话正在占用服务，导致 capyclaw 套件无法安装或运行。勾选要停用的项，点“停用并继续修复”；不勾选的保持原样（对应套件可能仍会失败）。若被其他会话占用，请先关闭那些会话窗口。',
        conflictSuperseded: '与组合包重复注册', conflictTakeover: '占用 ddr0-account 需要的服务', conflictDisableContinue: '停用并继续修复', conflictSkip: '跳过，直接修复', conflictCancel: '取消',
        conflictHint: '该服务已被另一个正在运行的插件提供（常见于套件与旧独立技能包重复、或内置插件冲突）。请停用冲突插件，或完全退出并重启 DSH 后点“重试”；完整原因见“查看操作日志”。',
        conflictAccountHint: 'DeepSeek 账号服务被内置账号插件占用。ddr0-account 的接管补丁需在干净启动时生效：请完全退出并重启 DSH 再点“重试”；若仍冲突，请在插件管理里停用内置账号插件后重试。',
        viewLog: '查看操作日志', itemLog: '日志', logTitle: '操作日志', logHint: '完整操作记录（含完整错误诊断），重启后仍保留。可复制全部发给维护者排查。',
        copyLog: '复制全部', copied: '已复制', copyFailed: '复制失败，请手动选择文本', logEmpty: '暂无操作记录',
        missingHint: '以下依赖尚未安装：', mismatchHint: '以下依赖已安装但版本与清单不符：',
        repair: '一键修复', repairingTitle: '正在修复依赖…', repairDone: '依赖修复完成', repairFailed: '部分依赖未能修复',
        recheck: '重新检查', healthUnavailable: '无法读取依赖状态：', noPlugins: '清单中没有适用于当前系统的依赖。',
        expected: '需要', current: '当前', localDev: '本地开发链接（受保护）',
        pendingLabel: '待拉起', pendingHint: '以下依赖已启用但实际没有运行（启动失败或尚未加载）。点“一键修复”尝试拉起，无法拉起的会如实列出：',
        activate: '拉起', activateSelected: '拉起所选', activateAll: '全部拉起',
        activatingTitle: '正在拉起插件…', activateDone: '拉起完成', activateFailed: '部分插件未能拉起',
        livenessUnverified: '运行状态未能验证（插件管理器不可用），“运行中”仅表示已启用。',
        noEntryHint: '该依赖没有可拉起的运行条目，需完全退出并重新打开 DSH。', failedStart: '启动失败',
      },
      en: {
        dock: 'Environment', scanning: 'Scanning environment…', scanningHint: 'Detecting the OS and comparing this profile with the target environment.',
        consentTitle: 'Confirm environment changes', consentHint: 'These changes are about to run. Select the items to execute, then confirm.',
        install: 'Install', upgrade: 'Upgrade', downgrade: 'Downgrade', remove: 'Remove', keep: 'Keep', enable: 'Enable',
        local: 'Local dev link (protected, never replaced)', skipped: 'Skipped', blockers: 'Cannot proceed',
        confirm: 'Agree & install', cancel: 'Cancel', close: 'Close', dismiss: 'Not now',
        applying: 'Setting up environment…', progress: 'Progress', done: 'Environment setup complete', failed: 'Setup did not fully succeed',
        restart: 'Some changes require a DSH restart to take effect.', pending: 'Pending', installing: 'Downloading & installing', updating: 'Upgrading',
        replacing: 'Replacing version', removing: 'Removing', enabling: 'Enabling', working: 'Working',
        nothing: 'This profile already matches the target. Nothing to change.', selectAll: 'Select all', allowChanges: 'Allow version changes',
        error: 'Error', retry: 'Rescan', stateDownload: 'Downloading & installing',
        manualTitle: 'Manual steps needed', stopBundle: 'Disable here', stopFailed: 'Disable failed',
        stopBundleHint: 'Other sessions/windows are still using this plugin, so DSH refuses to remove/replace it live. Close every session that uses it (or all sessions). You can also click "Disable here" first, then "Retry".',
        stopBundleDone: 'Disabled in this profile. Click "Retry" to continue.',
        registryHint: 'The registry cannot find this version yet (the mirror may still be syncing). Wait a moment, then click "Retry".',
        restartHint: 'Fully quit and reopen DSH, then click "Retry".', retryHint: 'Click "Retry" below to try again. If it keeps failing, follow the guidance above.',
        retryItem: 'Retry', blockedManual: 'This plugin is system-managed and cannot be disabled/removed here; no manual action is possible.',
        health: 'Dependencies', healthTitle: 'Dependency manager', healthHint: 'Reconcile against the manifest: install missing, sync wrong versions, enable all disabled, start enabled-but-not-running. Fix all = sync every version + enable everything (manifest deps only).',
        running: 'Running', notEnabled: 'Disabled', notInstalled: 'Missing', mismatch: 'Wrong version',
        allRunning: 'Every manifest dependency is installed and running.', enableSelected: 'Enable selected', enableAll: 'Enable all',
        enableDone: 'Enable complete', enableFailed: 'Some plugins could not be enabled', enablingTitle: 'Enabling plugins…',
        back: 'Back', cancelAll: 'Cancel all', blockedHint: 'These plugins are system-managed and cannot be enabled here:', disabledHint: 'Installed but disabled. Fix all enables every one of them; you can also enable individually:',
        enableOne: 'Enable',
        conflictsTitle: 'Conflicting dependencies found', conflictsHint: 'These plugins/sessions hold services that block capyclaw suites from installing or running. Check the ones to disable, then click "Disable & continue"; unchecked ones stay as they are (their suite may still fail). If another session holds a plugin, close that session window first.',
        conflictSuperseded: 'Duplicate registration with suite', conflictTakeover: 'Holds a service ddr0-account needs', conflictDisableContinue: 'Disable & continue', conflictSkip: 'Skip, repair anyway', conflictCancel: 'Cancel',
        conflictHint: 'Another running plugin already provides this service (often a suite vs an old standalone skill bundle, or a built-in conflict). Disable the conflicting plugin, or fully quit and restart DSH, then Retry. See the operation log for the full cause.',
        conflictAccountHint: 'The DeepSeek account service is held by the built-in account plugin. ddr0-account takes over on a clean start: fully quit and restart DSH, then Retry; if it still conflicts, disable the built-in account plugin and retry.',
        viewLog: 'View operation log', itemLog: 'Log', logTitle: 'Operation log', logHint: 'Complete operation records with full error diagnostics, kept across restarts. Copy all and send to the maintainer for debugging.',
        copyLog: 'Copy all', copied: 'Copied', copyFailed: 'Copy failed; select the text manually', logEmpty: 'No operations logged yet',
        missingHint: 'These dependencies are not installed yet:', mismatchHint: 'These dependencies are installed at a version that differs from the manifest:',
        repair: 'Fix all', repairingTitle: 'Repairing dependencies…', repairDone: 'Dependency repair complete', repairFailed: 'Some dependencies could not be repaired',
        recheck: 'Recheck', healthUnavailable: 'Cannot read dependency status:', noPlugins: 'No manifest dependencies apply to this OS.',
        expected: 'Want', current: 'Have', localDev: 'Local dev link (protected)',
        pendingLabel: 'Not running', pendingHint: 'These dependencies are enabled but not actually running (failed to start or not loaded). "Fix all" tries to start them; anything that cannot start is listed honestly:',
        activate: 'Start', activateSelected: 'Start selected', activateAll: 'Start all',
        activatingTitle: 'Starting plugins…', activateDone: 'Start complete', activateFailed: 'Some plugins could not be started',
        livenessUnverified: 'Liveness could not be verified (plugin manager unavailable); "running" only means enabled.',
        noEntryHint: 'This dependency has no live entry to start; fully quit and reopen DSH.', failedStart: 'Failed to start',
      },
    }

    const openSubs = new Set()
    function requestOpen() { for (const fn of openSubs) { try { fn() } catch { /* subscriber gone */ } } }
    // Floating-icon visibility coordination: the icon hides while the wizard window is open.
    let wizardOpen = false
    const fabSubs = new Set()
    function setWizardOpen(v) { if (wizardOpen === v) return; wizardOpen = v; for (const fn of fabSubs) { try { fn(v) } catch { /* subscriber gone */ } } }

    async function api(route, opts) {
      const res = await fetch(location.origin + API + route, opts)
      const text = await res.text()
      let data = null
      try { data = text ? JSON.parse(text) : null } catch { data = null }
      if (!data || typeof data !== 'object') {
        // Empty/non-JSON body means the request never reached the wizard handler:
        // the host plugin is not active (bundle not enabled) or its routes are not
        // registered on the web server that serves THIS page. Surface the HTTP status
        // AND the exact origin we fetched, so a mismatch between the GUI origin and the
        // host's registered webServer origin can be diagnosed remotely.
        throw new Error(`环境向导后端未就绪 (HTTP ${res.status} @ ${location.origin})：请在插件管理器中启用 CapyClaw 并重启 DSH。 / Wizard backend not ready (HTTP ${res.status} @ ${location.origin}): enable CapyClaw in the plugin manager and restart DSH.`)
      }
      return data
    }
    // The desktop dsh-app:// protocol bridge only answers GET/HEAD resource routes
    // (POST is rejected 405), so every wizard call — including the mutating ones — is a
    // GET with query params. Consent is still bound to a server-side scanId and requires
    // the user's explicit click; this is a local loopback app, not a public HTTP API.
    const post = (route, body) => {
      const q = new URLSearchParams()
      for (const [k, v] of Object.entries(body || {})) {
        if (Array.isArray(v)) v.forEach((x) => q.append(k, String(x)))
        else if (typeof v === 'boolean') q.set(k, v ? '1' : '0')
        else if (v !== undefined && v !== null) q.set(k, String(v))
      }
      const qs = q.toString()
      return api(route + (qs ? '?' + qs : ''))
    }

    function actionLabel(t, action, direction) {
      if (action === 'version-change') return direction === 'downgrade' ? t.downgrade : t.upgrade
      return t[action] || action
    }
    function phaseLabel(t, phase) {
      return ({ installing: t.installing, updating: t.updating, replacing: t.replacing, removing: t.removing, enabling: t.enabling, activating: t.activatingTitle })[phase] || t.working
    }
    // Compact, human-readable error text: manager errors are {code, diagnostic} objects
    // whose diagnostic is a long pnpm log. pnpm prints UNbracketed `ERR_PNPM_*` lines (often
    // padded with thin spaces), so surface the first real error line — not just a bracketed
    // [ERR_…] that pnpm never emits — otherwise the user only sees the bare code.
    function errText(e) {
      if (typeof e === 'string') return e
      if (e && typeof e === 'object') {
        const diag = String(e.diagnostic || '')
        const lines = diag.split('\n')
        const errLine = lines.find((l) => /ERR_[A-Z_]+/.test(l))
          || lines.find((l) => /\b(error|failed|cannot|unable|not found|no matching|has been registered|already registered)\b/i.test(l))
          || lines.find((l) => l.trim().length > 0)
        const detail = errLine ? errLine.replace(/[\u2009\u200a\u202f]/g, ' ').trim().slice(0, 220) : ''
        return (e.code || 'error') + (detail ? ' — ' + detail : '')
      }
      return String(e ?? '')
    }
    if (typeof window !== 'undefined') window.__capyclawEnvErrText = errText

    const css = `
.cenv-root{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45);pointer-events:auto;font-family:inherit}
.cenv-card{width:min(560px,92vw);max-height:82vh;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1f2329);border:1px solid var(--dsw-alias-border,#e5e6eb);border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.18);overflow:hidden}
.cenv-head{display:flex;align-items:center;justify-content:space-between;padding:16px 20px;border-bottom:1px solid var(--dsw-alias-border,#e5e6eb)}
.cenv-title{font-size:15px;font-weight:600}
.cenv-x{border:none;background:transparent;color:var(--dsw-alias-label-secondary,#86909c);font-size:18px;cursor:pointer;line-height:1}
.cenv-body{padding:16px 20px;overflow:auto}
.cenv-hint{font-size:12px;color:var(--dsw-alias-label-secondary,#86909c);margin:0 0 12px}
.cenv-row{display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--dsw-alias-border,#e5e6eb);border-radius:8px;margin-bottom:8px;font-size:13px}
.cenv-row input{accent-color:var(--dsw-alias-primary,#3370ff)}
.cenv-badge{font-size:11px;padding:2px 8px;border-radius:10px;background:var(--dsw-alias-fill-secondary,#f2f3f5);color:var(--dsw-alias-label-secondary,#86909c);white-space:nowrap}
.cenv-badge.install{background:#e8f3ff;color:#3370ff}
.cenv-badge.remove{background:#ffece8;color:#f53f3f}
.cenv-badge.version-change{background:#fff7e8;color:#ff7d00}
.cenv-name{flex:1;word-break:break-all}
.cenv-spec{color:var(--dsw-alias-label-secondary,#86909c);font-size:11px}
.cenv-foot{display:flex;align-items:center;justify-content:flex-end;gap:10px;padding:14px 20px;border-top:1px solid var(--dsw-alias-border,#e5e6eb)}
.cenv-btn{border:1px solid var(--dsw-alias-border,#e5e6eb);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1f2329);border-radius:8px;padding:7px 16px;font-size:13px;cursor:pointer}
.cenv-btn.primary{background:var(--dsw-alias-primary,#3370ff);border-color:var(--dsw-alias-primary,#3370ff);color:#fff}
.cenv-btn:disabled{opacity:.5;cursor:not-allowed}
.cenv-bar{height:8px;border-radius:4px;background:var(--dsw-alias-fill-secondary,#f2f3f5);overflow:hidden;margin:10px 0}
.cenv-bar>div{height:100%;background:var(--dsw-alias-primary,#3370ff);transition:width .3s}
.cenv-spin{width:28px;height:28px;border:3px solid var(--dsw-alias-fill-secondary,#f2f3f5);border-top-color:var(--dsw-alias-primary,#3370ff);border-radius:50%;animation:cenv-spin 1s linear infinite;margin:8px auto}
@keyframes cenv-spin{to{transform:rotate(360deg)}}
.cenv-center{text-align:center;padding:20px 0}
.cenv-block{background:#ffece8;color:#f53f3f;border-radius:8px;padding:10px 12px;font-size:12px;margin-bottom:10px}
.cenv-note{font-size:12px;color:var(--dsw-alias-label-secondary,#86909c);margin-top:8px}
.cenv-state{font-size:11px;color:var(--dsw-alias-label-secondary,#86909c);white-space:nowrap}
.cenv-state.failed{color:#f53f3f}
.cenv-state.done{color:#00b42a}
.cenv-fab{position:fixed;right:18px;bottom:96px;z-index:1100;width:44px;height:44px;border-radius:50%;display:flex;align-items:center;justify-content:center;border:1px solid var(--dsw-alias-border,#e5e6eb);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-primary,#3370ff);box-shadow:0 4px 16px rgba(0,0,0,.16);cursor:pointer;pointer-events:auto;transition:transform .15s,box-shadow .15s}
.cenv-fab:hover{transform:translateY(-2px);box-shadow:0 6px 20px rgba(0,0,0,.22)}
.cenv-manual{background:var(--dsw-alias-fill-secondary,#f7f8fa);color:var(--dsw-alias-label-primary,#1f2329);border:1px solid var(--dsw-alias-border,#e5e6eb)}
.cenv-manual-head{font-weight:600;margin-bottom:6px;word-break:break-all}
.cenv-manual-hint{margin:4px 0 8px;color:var(--dsw-alias-label-secondary,#86909c)}
.cenv-manual-actions{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}
.cenv-logrow{border:1px solid var(--dsw-alias-border,#e5e6eb);border-radius:8px;padding:8px 10px;margin-bottom:8px;font-size:12px}
.cenv-logmeta{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:4px}
.cenv-logtime{color:var(--dsw-alias-label-secondary,#86909c);font-size:11px}
.cenv-logpre{white-space:pre-wrap;word-break:break-all;font-size:11px;line-height:1.5;max-height:180px;overflow:auto;background:var(--dsw-alias-fill-secondary,#f7f8fa);border-radius:6px;padding:8px;margin:4px 0 0;user-select:text;font-family:ui-monospace,Consolas,monospace}
.cenv-ver{font-size:11px;color:var(--dsw-alias-label-secondary,#86909c);font-weight:400;margin-left:8px}
`

    function Wizard() {
      const lang = (typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')) ? 'zh' : 'en'
      const t = STRINGS[lang]
      const [phase, setPhase] = useState('hidden')
      const [job, setJob] = useState(null)
      const [selected, setSelected] = useState({})
      const [error, setError] = useState(null)
      const [stopped, setStopped] = useState({})
      const [busyName, setBusyName] = useState(null)
      const [health, setHealth] = useState(null)
      const [version, setVersion] = useState(null)
      const [logEntries, setLogEntries] = useState(null)
      const [logFilter, setLogFilter] = useState({})
      const [copied, setCopied] = useState(false)
      const [conflictList, setConflictList] = useState(null)
      const [conflictSel, setConflictSel] = useState({})
      const logFromRef = useRef('result')
      const returnPhaseRef = useRef('consent')
      const pollRef = useRef(null)
      const cardRef = useRef(null)

      const stopPoll = useCallback(() => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null } }, [])

      const beginScan = useCallback(async () => {
        setError(null); setJob(null); setPhase('scanning')
        try {
          const res = await post('scan', {})
          if (!res.ok) throw new Error(res.error || 'scan failed')
          const id = res.job.id
          stopPoll()
          pollRef.current = setInterval(async () => {
            try {
              const r = await api('jobs/' + id)
              if (!r.ok) return
              setJob(r.job)
              if (r.job.status === 'done') {
                stopPoll()
                const actions = r.job.plan?.actions || []
                const sel = {}
                for (const a of actions) if (a.action !== 'keep') sel[a.name] = true
                setSelected(sel)
                setPhase('consent')
              } else if (r.job.status === 'failed') {
                stopPoll(); setError(r.job.error || 'scan failed'); setPhase('consent')
              }
            } catch { /* transient poll error; keep trying */ }
          }, 600)
        } catch (e) { setError(String(e?.message || e)); setPhase('consent') }
      }, [stopPoll])

      useEffect(() => {
        const handler = () => { beginScan() }
        openSubs.add(handler)
        let cancelled = false
        api('state').then((s) => { if (!cancelled && s.ok) { if (s.version) setVersion(s.version); if (!s.onboarded && !s.running) beginScan() } }).catch(() => {})
        return () => { cancelled = true; openSubs.delete(handler); stopPoll() }
      }, [beginScan, stopPoll])

      // Tell the floating icon to hide while this window is open, and to reappear on unmount.
      useEffect(() => { setWizardOpen(phase !== 'hidden') }, [phase])
      useEffect(() => () => setWizardOpen(false), [])

      const dismiss = useCallback(async () => {
        stopPoll()
        if (phase === 'consent' || phase === 'scanning') { try { await post('dismiss', {}) } catch { /* best effort */ } }
        setPhase('hidden'); setJob(null); setError(null)
      }, [phase, stopPoll])

      // Manual-intervention escape hatch: disable a running bundle that blocked a
      // remove/replace (bundle-in-use / stop-profile), then the user rescans to continue.
      const stopBundle = useCallback(async (name) => {
        setBusyName(name); setError(null)
        try {
          const r = await post('stop-bundle', { name })
          if (r.ok) setStopped((s) => ({ ...s, [name]: true }))
          else setError(errText(r.error) || t.stopFailed)
        } catch (e) { setError(String(e?.message || e)) }
        finally { setBusyName(null) }
      }, [t])

      // Dependency manager: reconcile the shipped manifest against installed/enabled state.
      // Lists missing (install), wrong-version (repair) and disabled (enable) dependencies and
      // offers one-click fix-all. A failed read (ok:false) is surfaced as an error, never as a
      // false all-clear.
      const openHealth = useCallback(async (from) => {
        returnPhaseRef.current = from || 'consent'
        setError(null); setHealth(null); setPhase('health')
        try { setHealth(await api('health')) } catch (e) { setError(String(e?.message || e)) }
      }, [])

      const recheck = useCallback(async () => {
        setError(null); setHealth(null)
        try { const h = await api('health'); setHealth(h); if (h?.version) setVersion(h.version) } catch (e) { setError(String(e?.message || e)) }
      }, [])

      // Enable ONE optional (disabled) dependency, explicitly chosen by the user. Repair never
      // auto-enables disabled deps; this is the per-item consent path. Runs as a progress job.
      const enableOne = useCallback(async (name) => {
        setPhase('applying'); setError(null); setJob(null)
        try {
          const res = await post('enable', { names: [name] })
          if (!res.ok) throw new Error(res.error || 'enable failed')
          const id = res.job.id
          stopPoll()
          pollRef.current = setInterval(async () => {
            try {
              const r = await api('jobs/' + id)
              if (!r.ok) return
              setJob(r.job)
              if (r.job.status === 'done' || r.job.status === 'failed') { stopPoll(); setPhase('result') }
            } catch { /* keep polling */ }
          }, 500)
        } catch (e) { setError(String(e?.message || e)); setPhase('result') }
      }, [stopPoll])

      // Complete operation log viewer: full diagnostics, persisted across restarts, copyable.
      const openLog = useCallback(async (from, filter = {}) => {
        logFromRef.current = from || 'result'
        setLogFilter(filter); setLogEntries(null); setCopied(false); setError(null); setPhase('log')
        try {
          const qs = Object.entries(filter).filter(([, v]) => v != null && v !== '').map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&')
          const r = await api('log' + (qs ? '?' + qs : ''))
          setLogEntries(r.ok ? (r.entries || []) : [])
          if (!r.ok) setError(errText(r.error))
        } catch (e) { setLogEntries([]); setError(String(e?.message || e)) }
      }, [])

      const copyLog = useCallback(async () => {
        const text = (logEntries || []).map((e) => {
          const time = new Date(e.at).toLocaleString()
          const head = `[${time}] ${e.name || '*'} · ${e.action || ''} · ${e.ok ? 'OK' : 'FAILED'}${e.application ? ' · ' + e.application : ''}${e.code ? ' · ' + e.code : ''}${e.recovered ? ' · recovered:' + e.recovered : ''}${e.note ? ' · ' + e.note : ''}`
          return head + (e.diagnostic ? '\n' + e.diagnostic : '')
        }).join('\n\n')
        try {
          if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text) }
          else {
            const ta = document.createElement('textarea')
            ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'
            document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove()
          }
          setCopied(true); setTimeout(() => setCopied(false), 2000)
        } catch { setError(t.copyFailed) }
      }, [logEntries, t])

      // 全部取消: abort the running repair/apply job; when idle, close the panel.
      const cancelAll = useCallback(async () => {
        if (phase === 'applying' && job?.id) { try { await post('cancel', { jobId: job.id }) } catch { /* best effort */ } return }
        await dismiss()
      }, [phase, job, dismiss])

      // One-click fix-all = 全部同步版本 + 全部启用, as a single host progress job.
      // Before mutating, detect conflicting plugins (superseded standalone skill bundles,
      // built-in account plugin blocking ddr0-account). If any exist, pop a confirmation
      // prompt letting the user choose which to disable; only confirmed names are disabled.
      const runRepairJob = useCallback(async (confirmDisable) => {
        setPhase('applying'); setError(null); setJob(null)
        try {
          const res = await post('repair', confirmDisable && confirmDisable.length ? { confirmDisable } : {})
          if (!res.ok) throw new Error(res.error || 'repair failed')
          const id = res.job.id
          stopPoll()
          pollRef.current = setInterval(async () => {
            try {
              const r = await api('jobs/' + id)
              if (!r.ok) return
              setJob(r.job)
              if (r.job.status === 'done' || r.job.status === 'failed') { stopPoll(); setPhase('result') }
            } catch { /* keep polling */ }
          }, 500)
        } catch (e) { setError(String(e?.message || e)); setPhase('result') }
      }, [stopPoll])

      const startRepair = useCallback(async () => {
        setError(null)
        try {
          const c = await api('conflicts')
          const conflicts = c.ok ? (c.conflicts || []) : []
          if (conflicts.length) {
            setConflictList(conflicts)
            setConflictSel(Object.fromEntries(conflicts.map((x) => [x.name, true])))
            setPhase('conflicts')
            return
          }
        } catch { /* detection unavailable: proceed; failures surface with options */ }
        await runRepairJob([])
      }, [runRepairJob])

      const confirmConflicts = useCallback(async () => {
        const names = (conflictList || []).filter((x) => conflictSel[x.name]).map((x) => x.name)
        await runRepairJob(names)
      }, [conflictList, conflictSel, runRepairJob])

      useEffect(() => {
        if (phase === 'hidden') return
        const onKey = (e) => { if (e.key === 'Escape') dismiss() }
        window.addEventListener('keydown', onKey)
        if (cardRef.current) cardRef.current.focus()
        return () => window.removeEventListener('keydown', onKey)
      }, [phase, dismiss])

      const startApply = useCallback(async () => {
        const plan = job?.plan
        if (!plan) return
        const exclude = (plan.actions || []).filter((a) => a.action !== 'keep' && !selected[a.name]).map((a) => a.name)
        setPhase('applying'); setError(null)
        try {
          const res = await post('apply', { scanId: job.id, exclude, allowVersionChange: true })
          if (!res.ok) throw new Error(res.error || 'apply failed')
          const id = res.job.id
          stopPoll()
          pollRef.current = setInterval(async () => {
            try {
              const r = await api('jobs/' + id)
              if (!r.ok) return
              setJob(r.job)
              if (r.job.status === 'done' || r.job.status === 'failed') { stopPoll(); setPhase('result') }
            } catch { /* keep polling */ }
          }, 700)
        } catch (e) { setError(String(e?.message || e)); setPhase('result') }
      }, [job, selected, stopPoll])

      const cancelApply = useCallback(async () => {
        if (job?.id) { try { await post('cancel', { jobId: job.id }) } catch { /* best effort */ } }
      }, [job])

      // Every failed item offers a concrete "retry" option: re-run the comprehensive repair
      // (dependency manager) or re-scan (custom-manifest apply). Repair is idempotent — items
      // already fixed become "keep", so retrying only re-attempts what is still broken.
      const retryJob = useCallback(() => {
        if (job?.kind === 'apply') return beginScan()
        return startRepair()
      }, [job, beginScan, startRepair])

      if (phase === 'hidden') return null

      const plan = job?.plan
      const actionable = (plan?.actions || []).filter((a) => a.action !== 'keep')
      const localItems = (plan?.actions || []).filter((a) => a.action === 'keep' && a.local)
      const blockers = plan?.blockers || []
      const selectedCount = actionable.filter((a) => selected[a.name]).length
      const canApply = plan && plan.ready && blockers.length === 0 && selectedCount > 0 && !error

      const rows = []
      if (phase === 'consent' && plan) {
        for (const a of actionable) {
          rows.push(h('label', { className: 'cenv-row', key: a.name },
            h('input', { type: 'checkbox', checked: Boolean(selected[a.name]), onChange: (e) => setSelected((s) => ({ ...s, [a.name]: e.target.checked })) }),
            h('span', { className: 'cenv-badge ' + a.action }, actionLabel(t, a.action, a.direction)),
            h('span', { className: 'cenv-name' }, a.name, a.spec ? h('span', { className: 'cenv-spec' }, '  ' + a.spec) : null),
          ))
        }
        for (const a of localItems) {
          rows.push(h('div', { className: 'cenv-row', key: 'local-' + a.name },
            h('span', { className: 'cenv-badge' }, t.keep),
            h('span', { className: 'cenv-name' }, a.name, h('span', { className: 'cenv-spec' }, '  ' + t.local)),
          ))
        }
      }

      let body
      if (phase === 'scanning') {
        body = h('div', { className: 'cenv-center' }, h('div', { className: 'cenv-spin' }), h('div', null, t.scanning), h('p', { className: 'cenv-hint' }, t.scanningHint))
      } else if (phase === 'consent') {
        body = h('div', null,
          h('p', { className: 'cenv-hint' }, t.consentHint),
          error ? h('div', { className: 'cenv-block' }, t.error + ': ' + error) : null,
          blockers.length ? h('div', { className: 'cenv-block' }, t.blockers + ': ' + blockers.join('; ')) : null,
          actionable.length === 0 && !error ? h('div', { className: 'cenv-note' }, t.nothing) : null,
          rows,
        )
      } else if (phase === 'health') {
        const disabled = health?.disabled || []
        const missing = health?.missing || []
        const mismatch = health?.mismatch || []
        const pending = health?.pending || []
        const blocked = health?.blocked || []
        const runningCount = (health?.running || []).length
        const itemByName = {}
        for (const it of (health?.items || [])) itemByName[it.name] = it
        const needsRepair = Boolean(health?.needsRepair)
        const needsActivate = Boolean(health?.needsActivate)
        body = h('div', null,
          h('p', { className: 'cenv-hint' }, t.healthHint),
          error ? h('div', { className: 'cenv-block' }, t.error + ': ' + error) : null,
          !health ? h('div', { className: 'cenv-center' }, h('div', { className: 'cenv-spin' }))
            : !health.ok ? h('div', { className: 'cenv-block' }, t.healthUnavailable + ' ' + errText(health.error))
            : (health.total || 0) === 0 ? h('div', { className: 'cenv-note' }, t.noPlugins)
            : h('div', null,
              h('div', { className: 'cenv-note' }, t.running + ': ' + runningCount + ' · ' + t.pendingLabel + ': ' + pending.length + ' · ' + t.notEnabled + ': ' + disabled.length + ' · ' + t.notInstalled + ': ' + missing.length + ' · ' + t.mismatch + ': ' + mismatch.length),
              health.livenessVerified === false ? h('div', { className: 'cenv-note' }, t.livenessUnverified) : null,
              !needsRepair && !needsActivate ? h('div', { className: 'cenv-note' }, t.allRunning) : null,
              missing.length ? h('div', { className: 'cenv-hint', style: { margin: '10px 0 6px' } }, t.missingHint) : null,
              missing.map((n) => h('div', { className: 'cenv-row', key: 'm-' + n },
                h('span', { className: 'cenv-badge install' }, t.notInstalled),
                h('span', { className: 'cenv-name' }, n, itemByName[n]?.spec ? h('span', { className: 'cenv-spec' }, '  ' + itemByName[n].spec) : null))),
              mismatch.length ? h('div', { className: 'cenv-hint', style: { margin: '10px 0 6px' } }, t.mismatchHint) : null,
              mismatch.map((n) => {
                const it = itemByName[n] || {}
                return h('div', { className: 'cenv-row', key: 'v-' + n },
                  h('span', { className: 'cenv-badge upgrade' }, t.mismatch),
                  h('span', { className: 'cenv-name' }, n, h('span', { className: 'cenv-spec' }, '  ' + t.current + ' ' + (it.current || '?') + ' → ' + t.expected + ' ' + (it.expected || '?'))))
              }),
              disabled.length ? h('div', { className: 'cenv-hint', style: { margin: '10px 0 6px' } }, t.disabledHint) : null,
              disabled.map((n) => {
                const it = itemByName[n] || {}
                return h('div', { className: 'cenv-row', key: 'd-' + n },
                  h('span', { className: 'cenv-badge' }, t.notEnabled),
                  h('span', { className: 'cenv-name' }, n, it.current ? h('span', { className: 'cenv-spec' }, '  ' + it.current) : null),
                  h('button', { className: 'cenv-btn', style: { padding: '3px 10px', fontSize: 12 }, onClick: () => enableOne(n) }, t.enableOne))
              }),
              pending.length ? h('div', { className: 'cenv-hint', style: { margin: '10px 0 6px' } }, t.pendingHint) : null,
              pending.map((n) => {
                const it = itemByName[n] || {}
                return h('div', { className: 'cenv-row', key: 'p-' + n },
                  h('span', { className: 'cenv-badge upgrade' }, t.pendingLabel),
                  h('span', { className: 'cenv-name' }, n,
                    it.fiberPhase === 'failed' ? h('span', { className: 'cenv-spec' }, '  ' + t.failedStart + (it.diagnostic ? ': ' + errText(it.diagnostic) : ''))
                      : it.entryIds && it.entryIds.length === 0 ? h('span', { className: 'cenv-spec' }, '  ' + t.noEntryHint)
                        : it.fiberPhase ? h('span', { className: 'cenv-spec' }, '  ' + it.fiberPhase) : null))
              }),
              blocked.length ? h('div', { className: 'cenv-note' }, t.blockedHint + ' ' + blocked.map((b) => b.name).join(', ')) : null,
            ),
        )
      } else if (phase === 'applying') {
        const items = job?.items || {}
        body = h('div', null,
          h('div', null, job?.kind === 'enable' ? t.enablingTitle : job?.kind === 'repair' ? t.repairingTitle : job?.kind === 'activate' ? t.activatingTitle : t.applying),
          h('div', { className: 'cenv-bar' }, h('div', { style: { width: (job?.percent || 0) + '%' } })),
          h('div', { className: 'cenv-hint' }, t.progress + ': ' + (job?.percent || 0) + '%'),
          Object.values(items).map((it) => h('div', { className: 'cenv-row', key: it.name },
            h('span', { className: 'cenv-badge ' + it.action }, actionLabel(t, it.action)),
            h('span', { className: 'cenv-name' }, it.name),
            h('span', { className: 'cenv-state ' + it.state }, it.state === 'running' ? phaseLabel(t, it.phase) : it.state === 'done' ? '✓' : it.state === 'failed' ? '✗ ' + errText(it.error) : t.pending),
          )),
        )
      } else if (phase === 'result') {
        const ok = job?.ok
        const isEnable = job?.kind === 'enable'
        const isRepair = job?.kind === 'repair'
        const isActivate = job?.kind === 'activate'
        const failedResults = (job?.results || []).filter((r) => !r.ok)
        body = h('div', null,
          h('div', { className: 'cenv-title', style: { marginBottom: 8 } }, ok ? (isEnable ? t.enableDone : isRepair ? t.repairDone : isActivate ? t.activateDone : t.done) : (isEnable ? t.enableFailed : isRepair ? t.repairFailed : isActivate ? t.activateFailed : t.failed)),
          error ? h('div', { className: 'cenv-block' }, t.error + ': ' + error) : null,
          job?.restartRequired ? h('div', { className: 'cenv-note' }, t.restart) : null,
          failedResults.length ? h('div', { className: 'cenv-hint', style: { margin: '8px 0 4px' } }, t.manualTitle) : null,
          failedResults.map((r) => {
            const kind = r.manual?.kind
            const hint = kind === 'stop-bundle' ? (stopped[r.name] ? t.stopBundleDone : t.stopBundleHint)
              : kind === 'registry' ? t.registryHint
                : kind === 'restart' ? t.restartHint
                  : kind === 'blocked' ? t.blockedManual
                    : kind === 'conflict' ? (r.manual?.service === 'deepseekAccount' ? t.conflictAccountHint : t.conflictHint)
                      : t.retryHint
            return h('div', { className: 'cenv-block cenv-manual', key: r.name },
              h('div', { className: 'cenv-manual-head' }, r.name + ': ' + errText(r.error)),
              h('div', { className: 'cenv-manual-hint' }, hint),
              kind === 'blocked' ? null : h('div', { className: 'cenv-manual-actions' },
                kind === 'stop-bundle' && !stopped[r.name]
                  ? h('button', { className: 'cenv-btn', disabled: busyName === r.name, onClick: () => stopBundle(r.name) }, busyName === r.name ? t.working : t.stopBundle)
                  : null,
                h('button', { className: 'cenv-btn primary', onClick: retryJob }, t.retryItem),
                h('button', { className: 'cenv-btn', onClick: () => openLog('result', { name: r.name }) }, t.itemLog)),
            )
          }),
        )
      } else if (phase === 'conflicts') {
        body = h('div', null,
          h('p', { className: 'cenv-hint' }, t.conflictsHint),
          error ? h('div', { className: 'cenv-block' }, t.error + ': ' + error) : null,
          (conflictList || []).map((c) => h('label', { className: 'cenv-row', key: c.name, style: { display: 'flex', gap: 8, alignItems: 'flex-start' } },
            h('input', { type: 'checkbox', checked: Boolean(conflictSel[c.name]), onChange: (ev) => setConflictSel((s) => ({ ...s, [c.name]: ev.target.checked })), style: { marginTop: 3 } }),
            h('span', { style: { flex: 1 } },
              h('span', { className: 'cenv-name' }, c.name),
              h('span', { className: 'cenv-badge', style: { marginLeft: 6 } }, c.kind === 'service-takeover' ? t.conflictTakeover : t.conflictSuperseded),
              h('div', { className: 'cenv-spec' }, c.reason || '')))),
        )
      } else if (phase === 'log') {
        body = h('div', null,
          h('p', { className: 'cenv-hint' }, t.logHint),
          error ? h('div', { className: 'cenv-block' }, t.error + ': ' + error) : null,
          logEntries === null ? h('div', { className: 'cenv-center' }, h('div', { className: 'cenv-spin' }))
            : logEntries.length === 0 ? h('div', { className: 'cenv-note' }, t.logEmpty)
              : logEntries.map((e, i) => h('div', { className: 'cenv-logrow', key: i },
                h('div', { className: 'cenv-logmeta' },
                  h('span', { className: 'cenv-logtime' }, new Date(e.at).toLocaleString()),
                  h('span', { className: 'cenv-name' }, e.name || '*'),
                  h('span', { className: 'cenv-badge' }, e.action || ''),
                  h('span', { className: 'cenv-state ' + (e.ok ? 'done' : 'failed') }, e.ok ? '✓' : '✗'),
                  e.code ? h('span', { className: 'cenv-spec' }, e.code) : null,
                  e.recovered ? h('span', { className: 'cenv-spec' }, 'recovered: ' + e.recovered) : null),
                e.note ? h('div', { className: 'cenv-spec' }, e.note) : null,
                e.diagnostic ? h('pre', { className: 'cenv-logpre' }, e.diagnostic) : null)),
        )
      }

      const footer = phase === 'consent'
        ? h('div', { className: 'cenv-foot' },
            h('button', { className: 'cenv-btn', onClick: () => openHealth('consent') }, t.health),
            h('button', { className: 'cenv-btn', onClick: dismiss }, t.dismiss),
            h('button', { className: 'cenv-btn primary', disabled: !canApply, onClick: startApply }, t.confirm))
        : phase === 'health'
          ? h('div', { className: 'cenv-foot' },
              h('button', { className: 'cenv-btn', onClick: () => setPhase(returnPhaseRef.current) }, t.back),
              h('button', { className: 'cenv-btn', onClick: cancelAll }, t.cancelAll),
              h('button', { className: 'cenv-btn primary', disabled: !health?.ok || (!health?.needsRepair && !health?.needsActivate), onClick: startRepair }, t.repair))
          : phase === 'applying'
            ? h('div', { className: 'cenv-foot' }, h('button', { className: 'cenv-btn', onClick: cancelAll }, t.cancelAll))
            : phase === 'result'
              ? h('div', { className: 'cenv-foot' },
                  h('button', { className: 'cenv-btn', onClick: () => openHealth('result') }, t.health),
                  h('button', { className: 'cenv-btn', onClick: () => openLog('result', { jobId: job?.id }) }, t.viewLog),
                  h('button', { className: 'cenv-btn', onClick: retryJob }, t.retryItem),
                  h('button', { className: 'cenv-btn primary', onClick: dismiss }, t.close))
              : phase === 'conflicts'
                ? h('div', { className: 'cenv-foot' },
                    h('button', { className: 'cenv-btn', onClick: () => setPhase('health') }, t.conflictCancel),
                    h('button', { className: 'cenv-btn', onClick: () => runRepairJob([]) }, t.conflictSkip),
                    h('button', { className: 'cenv-btn primary', disabled: !(conflictList || []).some((c) => conflictSel[c.name]), onClick: confirmConflicts }, t.conflictDisableContinue))
                : phase === 'log'
                  ? h('div', { className: 'cenv-foot' },
                      h('button', { className: 'cenv-btn', onClick: () => setPhase(logFromRef.current) }, t.back),
                      h('button', { className: 'cenv-btn primary', disabled: !logEntries || logEntries.length === 0, onClick: copyLog }, copied ? t.copied : t.copyLog))
                  : null

      return h('div', { className: 'cenv-root' },
        h('div', { className: 'cenv-card', ref: cardRef, tabIndex: -1, role: 'dialog', 'aria-modal': true },
          h('div', { className: 'cenv-head' },
            h('span', { className: 'cenv-title' },
              phase === 'consent' ? t.consentTitle
                : phase === 'health' ? t.healthTitle
                  : phase === 'conflicts' ? t.conflictsTitle
                    : phase === 'log' ? t.logTitle
                      : phase === 'applying' ? (job?.kind === 'enable' ? t.enablingTitle : job?.kind === 'repair' ? t.repairingTitle : job?.kind === 'activate' ? t.activatingTitle : t.applying)
                        : phase === 'result' ? (job?.kind === 'enable' ? (job?.ok ? t.enableDone : t.enableFailed) : job?.kind === 'repair' ? (job?.ok ? t.repairDone : t.repairFailed) : job?.kind === 'activate' ? (job?.ok ? t.activateDone : t.activateFailed) : (job?.ok ? t.done : t.failed))
                          : t.scanning,
              version ? h('span', { className: 'cenv-ver' }, 'v' + version) : null),
            h('button', { className: 'cenv-x', onClick: dismiss, 'aria-label': t.close }, '×')),
          h('div', { className: 'cenv-body' }, body),
          footer,
        ))
    }

    function FloatingIcon() {
      const lang = (typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')) ? 'zh' : 'en'
      const t = STRINGS[lang]
      const [hide, setHide] = useState(wizardOpen)
      useEffect(() => { const fn = (v) => setHide(v); fabSubs.add(fn); return () => { fabSubs.delete(fn) } }, [])
      if (hide) return null
      return h('button', { className: 'cenv-fab', onClick: requestOpen, title: t.dock, 'aria-label': t.dock },
        h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('path', { d: 'M21 8l-9-5-9 5 9 5 9-5z' }),
          h('path', { d: 'M3 8v8l9 5 9-5V8' }),
          h('path', { d: 'M12 13v8' })))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // Inject the stylesheet once at activation, independent of the wizard's render.
        // The wizard returns null while hidden, so a <style> rendered inside it would
        // disappear exactly when the floating icon needs its CSS (closed state).
        const mountStyles = () => {
          if (typeof document === 'undefined' || !document.head) return () => {}
          const tag = document.createElement('style')
          tag.setAttribute('data-capyclaw-env', '')
          tag.textContent = css
          document.head.appendChild(tag)
          return () => { try { tag.remove() } catch { /* already gone */ } }
        }
        if (typeof ctx.effect === 'function') {
          try { ctx.effect(mountStyles, 'capyclaw-env: styles') } catch { mountStyles() }
        } else {
          mountStyles()
        }
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'capyclaw-env-wizard', order: 80 }, Wizard))
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'capyclaw-env-fab', order: 79 }, FloatingIcon))
      },
    }
  },
})