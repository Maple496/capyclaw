/* CapyClaw environment manager.
 * One dialog, one action: live dependency state -> 一键修复 (fix all) -> live progress.
 * Rendered in host slots; no external client packages, no DOM outside the component,
 * theme tokens only. */
window.__ModuleLoader__.load({
  id: 'capyclaw',
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useRef, useCallback } = React
    const h = React.createElement
    const API = '/capyclaw/environment/api/'

    const STRINGS = {
      zh: {
        dock: '环境装配',
        install: '安装', upgrade: '升级', downgrade: '降级', remove: '卸载', keep: '保留', enable: '启用',
        close: '关闭',
        applying: '正在装配环境…', progress: '进度', done: '环境装配完成', failed: '装配未完全成功',
        restart: '部分变更需要重启 DSH 后生效。', pending: '等待中', installing: '正在下载并安装', updating: '正在升级',
        replacing: '正在替换版本', removing: '正在卸载', enabling: '正在启用', working: '处理中',
        quarantining: '正在接管被占用的文件',
        error: '错误',
        manualTitle: '需要手动处理',
        stopBundleHint: '该插件仍被其他会话/窗口占用，DSH 不允许在运行中卸载/替换。请关闭所有正在使用它的会话（或全部会话），然后点“重试”。',
        registryHint: 'registry 暂时找不到该版本（镜像可能尚未同步）。稍等片刻后点“重试”。',
        restartHint: '需要完全退出 DSH 并重新打开，重启后点“重试”。', retryHint: '点下方“重试”再试一次；若持续失败，请按上方提示处理。',
        retryItem: '重试', blockedManual: '该插件由系统管理，无法在此停用/卸载，无需手动操作。',
        health: '依赖管理', healthTitle: '依赖管理', healthHint: '按依赖清单核对：缺失的安装、版本不符的同步、被停用的全部启用、已启用未运行的拉起。整块面板只有一个操作「一键修复」= 同步版本 + 安装缺失 + 全部启用 + 拉起未运行（只动清单内依赖；本地链接也会被启用/拉起，只是版本不会被替换）。',
        running: '运行中', notEnabled: '未启用', notInstalled: '缺失', mismatch: '版本不符',
        allRunning: '清单内的依赖都已安装并启用运行。',
        enableDone: '启用完成', enableFailed: '部分插件未能启用', enablingTitle: '正在启用插件…',
        back: '返回', cancelAll: '全部取消', blockedHint: '以下插件由系统管理，无法在此启用：', disabledHint: '以下依赖已安装但被停用，一键修复会全部启用：',
        conflictsTitle: '发现冲突依赖', conflictsHint: '以下插件/会话正在占用服务，导致 capyclaw 套件无法安装或运行。勾选要停用的项，点“停用并继续修复”；不勾选的保持原样（对应套件可能仍会失败）。若被其他会话占用，请先关闭那些会话窗口。',
        conflictSuperseded: '与组合包重复注册', conflictTakeover: '占用 ddr0-account 需要的服务', conflictDisableContinue: '停用并继续修复', conflictSkip: '跳过，直接修复', conflictCancel: '取消',
        conflictHint: '该服务已被另一个正在运行的插件提供（常见于套件与旧独立技能包重复、或内置插件冲突）。请停用冲突插件，或完全退出并重启 DSH 后点“重试”；完整原因见“查看操作日志”。',
        conflictAccountHint: 'DeepSeek 账号服务被内置账号插件占用。ddr0-account 的接管补丁需在干净启动时生效：请完全退出并重启 DSH 再点“重试”；若仍冲突，请在插件管理里停用内置账号插件后重试。',
        preflightTitle: '安装前环境检查',
        preflightHint: '安装/更新会让 pnpm 重装整个 profile。下面这些“会占用文件的进程”不用你处理：安装期间会自动接管（临时停用属主插件、结束占用进程，装完立刻恢复）。只有残留目录需要勾选清理。清单外的其他插件不会被停用。',
        staleLabel: '失败安装的残留目录',
        staleHint: '上次安装失败留下的 pnpm 临时目录，删除它们不影响已安装的插件：',
        procLabel: '占用依赖文件的进程',
        procHint: '这些进程从依赖目录启动并占着文件，安装时无法替换。安装期间它们会被自动接管：临时停用属主插件、结束进程，装完立刻恢复；勾选则表示现在就先结束它们：',
        noConflictItem: '没有发现冲突插件。',
        cleanContinue: '清理并继续',
        cleanSkip: '跳过，直接安装',
        cleanCancel: '取消',
        cleanupHint: '有清理项没完成（残留目录通常仍被某个进程占用）。关掉占用它的插件/进程，或完全重启 DSH 后再点“重试”；也可以先用“跳过，直接安装”看安装本身是否已能成功。',
        viewLog: '查看操作日志', itemLog: '日志', logTitle: '操作日志', logHint: '完整操作记录（含完整错误诊断），重启后仍保留。可复制全部发给维护者排查。',
        copyLog: '复制全部', copied: '已复制', copyFailed: '复制失败，请手动选择文本', logEmpty: '暂无操作记录',
        missingHint: '以下依赖尚未安装：', mismatchHint: '以下依赖已安装但版本与清单不符：',
        orphanLabel: '清单外残留', orphanHint: '以下 @capyclaw 插件已经安装，但当前依赖清单里没有它们（旧版本留下的残余）。「一键修复」会把它们删掉，让环境与清单一致：',
        outOfScopeHint: '以下插件不在管理范围内，不会被删除、停用或改版本：',
        scopeOutOfScope: '不属于本插件命名空间', scopeMachineLocal: '本地开发链接', scopeRequiredBy: '被这些保留的插件依赖：', scopeSelf: '管理器自身', scopeNotInstalled: '仅有声明，磁盘上不存在',
        repair: '一键修复', repairingTitle: '正在修复依赖…', repairDone: '依赖修复完成', repairFailed: '部分依赖未能修复',
        healthUnavailable: '无法读取依赖状态：', noPlugins: '清单中没有适用于当前系统的依赖。',
        expected: '需要', current: '当前', localLink: '本地链接', activate: '拉起',
        pendingLabel: '待拉起', pendingHint: '以下依赖已启用但实际没有运行（启动失败或尚未加载）。点「一键修复」尝试拉起，无法拉起的会如实列出：',
        activatingTitle: '正在拉起插件…', activateDone: '拉起完成', activateFailed: '部分插件未能拉起',
        livenessUnverified: '运行状态未能验证（插件管理器不可用），“运行中”仅表示已启用。',
        optionalHint: '以下可选组件未安装（不是故障，按需再装）：',
        providedHint: '以下组件由环境框架自带（已安装并随框架运行，无需再装）：',
        localProviderHint: '以下环境框架未安装：本机用开发副本（link:）提供它的成员。装框架会把同一批插件再加载一次，所以这里不装：',
        duplicateHint: '以下组件同时存在两份（框架自带的 + 顶层单独安装的），同一插件被加载了两次。请只保留一种安装方式：删掉顶层那份，或卸载框架：',
        noEntryHint: '该依赖没有可拉起的运行条目，需完全退出并重新打开 DSH。', failedStart: '启动失败',
        selfNewAvailable: '发现新版本', selfUpdateNow: '立即更新',
        selfUpdatingTitle: '正在更新管理器…', selfUpdateDone: '管理器更新完成', selfUpdateFailed: '管理器更新失败',
        selfInstalledPending: '管理器已装好，等待重启生效',
        selfUpdateHint: '更新管理器自身：它替换的正是当前正在运行的插件，所以安装期间这个面板会短时消失（十几秒），装好后自动回来。新代码需要完全退出并重新打开 DSH 才会生效。',
        selfTimeoutTitle: '更新结果待确认',
        selfTimeout: '更新超时：面板与后台的连接中断，无法确认结果。请完全退出 DSH 并重新打开——若新版本已装好，重启后即生效；再打开面板可看到最终结果。',
        selfUpdatedTo: '已更新到',
        restartToRun: '新版本已经装好，但当前运行的仍是旧代码：完全退出并重新打开 DSH 后才会切到新版本。',
        pendingRestartBar: '已装好 v{to}，当前仍在运行 v{from} —— 完全退出并重新打开 DSH 后生效。',
        firstRunHint: '首次设置：清单里的依赖还没安装，这不是故障。点「一键修复」会按顺序全部装好；安装期间会临时接管占用依赖文件的进程，装完自动恢复。',
        lockHint: '安装时有个从依赖目录启动的进程占着文件（pnpm 无法替换）。capyclaw 已临时停用它的属主插件并结束该进程，然后在同一保护下重试；若仍失败，点「重试」会再走一遍。',
        quarantinePending: '上次安装被中断：受影响的插件已自动恢复启用。',
        quarantineRestoreFailed: '上次安装被中断，这些插件未能自动恢复启用：',
      },
      en: {
        dock: 'Environment',
        install: 'Install', upgrade: 'Upgrade', downgrade: 'Downgrade', remove: 'Remove', keep: 'Keep', enable: 'Enable',
        close: 'Close',
        applying: 'Setting up environment…', progress: 'Progress', done: 'Environment setup complete', failed: 'Setup did not fully succeed',
        restart: 'Some changes require a DSH restart to take effect.', pending: 'Pending', installing: 'Downloading & installing', updating: 'Upgrading',
        replacing: 'Replacing version', removing: 'Removing', enabling: 'Enabling', working: 'Working',
        quarantining: 'Taking over the files still in use',
        error: 'Error',
        manualTitle: 'Manual steps needed',
        stopBundleHint: 'Other sessions/windows are still using this plugin, so DSH refuses to remove/replace it live. Close every session that uses it (or all sessions), then click "Retry".',
        registryHint: 'The registry cannot find this version yet (the mirror may still be syncing). Wait a moment, then click "Retry".',
        restartHint: 'Fully quit and reopen DSH, then click "Retry".', retryHint: 'Click "Retry" below to try again. If it keeps failing, follow the guidance above.',
        retryItem: 'Retry', blockedManual: 'This plugin is system-managed and cannot be disabled/removed here; no manual action is possible.',
        health: 'Dependencies', healthTitle: 'Dependency manager', healthHint: 'Reconcile against the manifest: install missing, sync wrong versions, enable all disabled, start enabled-but-not-running. The panel has a single action, "Fix all" = sync versions + install missing + enable everything + start what is not running (manifest deps only; local links are enabled/started too, only their version is never replaced).',
        running: 'Running', notEnabled: 'Disabled', notInstalled: 'Missing', mismatch: 'Wrong version',
        allRunning: 'Every manifest dependency is installed and running.',
        enableDone: 'Enable complete', enableFailed: 'Some plugins could not be enabled', enablingTitle: 'Enabling plugins…',
        back: 'Back', cancelAll: 'Cancel all', blockedHint: 'These plugins are system-managed and cannot be enabled here:', disabledHint: 'Installed but disabled; "Fix all" enables every one of them:',
        conflictsTitle: 'Conflicting dependencies found', conflictsHint: 'These plugins/sessions hold services that block capyclaw suites from installing or running. Check the ones to disable, then click "Disable & continue"; unchecked ones stay as they are (their suite may still fail). If another session holds a plugin, close that session window first.',
        conflictSuperseded: 'Duplicate registration with suite', conflictTakeover: 'Holds a service ddr0-account needs', conflictDisableContinue: 'Disable & continue', conflictSkip: 'Skip, repair anyway', conflictCancel: 'Cancel',
        conflictHint: 'Another running plugin already provides this service (often a suite vs an old standalone skill bundle, or a built-in conflict). Disable the conflicting plugin, or fully quit and restart DSH, then Retry. See the operation log for the full cause.',
        conflictAccountHint: 'The DeepSeek account service is held by the built-in account plugin. ddr0-account takes over on a clean start: fully quit and restart DSH, then Retry; if it still conflicts, disable the built-in account plugin and retry.',
        preflightTitle: 'Environment check before install',
        preflightHint: 'Installing/updating makes pnpm re-run over the whole profile. The file-holding processes below need no action from you: the install takes them over automatically (the owning plugin is paused, the holders are ended, and everything is restored right after). Only leftover staging directories need a checkbox. No plugin outside the manifest is disabled.',
        staleLabel: 'Leftovers from failed installs',
        staleHint: "pnpm's staging directories from earlier failed attempts. Removing them does not touch installed plugins:",
        procLabel: 'Processes holding dependency files',
        procHint: 'These were started from the dependency directory and hold its files, so pnpm cannot replace them. The install takes them over automatically: the owning plugin is paused, the processes are ended, and everything is restored as soon as it finishes. Checking the box ends them now instead:',
        noConflictItem: 'No conflicting plugins found.',
        cleanContinue: 'Clean & continue',
        cleanSkip: 'Skip, install anyway',
        cleanCancel: 'Cancel',
        cleanupHint: 'Some cleanup did not finish (a leftover directory is usually still held by a process). Close the plugin/process using it, or fully restart DSH, then Retry; or use "Skip, install anyway" to see whether the install itself already works.',
        viewLog: 'View operation log', itemLog: 'Log', logTitle: 'Operation log', logHint: 'Complete operation records with full error diagnostics, kept across restarts. Copy all and send to the maintainer for debugging.',
        copyLog: 'Copy all', copied: 'Copied', copyFailed: 'Copy failed; select the text manually', logEmpty: 'No operations logged yet',
        missingHint: 'These dependencies are not installed yet:', mismatchHint: 'These dependencies are installed at a version that differs from the manifest:',
        orphanLabel: 'Not in manifest', orphanHint: 'These @capyclaw plugins are installed but are not in the current dependency manifest (leftovers from an older manifest). "Fix all" removes them so the environment matches the manifest:',
        outOfScopeHint: 'These plugins are outside this manager\'s scope and are never removed, disabled, or version-changed:',
        scopeOutOfScope: 'not in this plugin\'s namespace', scopeMachineLocal: 'local development link', scopeRequiredBy: 'required by these kept plugins:', scopeSelf: 'the manager itself', scopeNotInstalled: 'declared but not on disk',
        repair: 'Fix all', repairingTitle: 'Repairing dependencies…', repairDone: 'Dependency repair complete', repairFailed: 'Some dependencies could not be repaired',
        healthUnavailable: 'Cannot read dependency status:', noPlugins: 'No manifest dependencies apply to this OS.',
        expected: 'Want', current: 'Have', localLink: 'Local link', activate: 'Start',
        pendingLabel: 'Not running', pendingHint: 'These dependencies are enabled but not actually running (failed to start or not loaded). "Fix all" tries to start them; anything that cannot start is listed honestly:',
        activatingTitle: 'Starting plugins…', activateDone: 'Start complete', activateFailed: 'Some plugins could not be started',
        livenessUnverified: 'Liveness could not be verified (plugin manager unavailable); "running" only means enabled.',
        optionalHint: 'These optional components are not installed (not a fault — install them when you need them):',
        providedHint: 'These components come inside the environment framework (already installed and running with it — do not install them again):',
        localProviderHint: 'Framework not installed: this profile carries its members as machine-local development checkouts (link:). Installing it would load the same plugins twice, so it is left out:',
        duplicateHint: 'These components exist twice (bundled in the framework AND installed at top level), so the same plugin is loaded twice. Keep only one: remove the top-level copy, or uninstall the framework:',
        noEntryHint: 'This dependency has no live entry to start; fully quit and reopen DSH.', failedStart: 'Failed to start',
        selfNewAvailable: 'New version available', selfUpdateNow: 'Update now',
        selfUpdatingTitle: 'Updating manager…', selfUpdateDone: 'Manager update complete', selfUpdateFailed: 'Manager update failed',
        selfInstalledPending: 'Manager installed — restart DSH to run it',
        selfUpdateHint: 'Updates the manager itself — it replaces the very plugin that is running, so this panel disappears for a few seconds during the install and comes back when it is done. The new code only runs after DSH is fully restarted.',
        selfTimeoutTitle: 'Update result unconfirmed',
        selfTimeout: 'Update timed out: the panel lost contact with the backend and cannot confirm the result. Fully quit and reopen DSH — if the new version installed, it takes effect on restart; reopen the panel to see the final result.',
        selfUpdatedTo: 'Updated to',
        restartToRun: 'The new version is installed, but the running code is still the old build: fully quit and reopen DSH to switch to it.',
        pendingRestartBar: 'v{to} is installed but v{from} is still running — fully quit and reopen DSH to apply it.',
        firstRunHint: 'First-time setup: the manifest dependencies are not installed yet — this is not a fault. "Fix all" installs every one of them in order; processes holding dependency files are paused for the install and restored right after.',
        lockHint: 'A process started from the dependency directory still held a file pnpm had to replace. capyclaw paused its owning plugin, ended the holder, and retried under that protection. If it still failed, "Retry" runs the same protected pass again.',
        quarantinePending: 'The previous install was interrupted: the affected plugins were re-enabled automatically.',
        quarantineRestoreFailed: 'The previous install was interrupted and these plugins could not be re-enabled automatically:',
      },
    }

    const openSubs = new Set()
    function requestOpen() { for (const fn of openSubs) { try { fn() } catch { /* subscriber gone */ } } }
    // Floating-icon visibility coordination: the icon hides while the wizard window is open.
    let wizardOpen = false
    const fabSubs = new Set()
    function setWizardOpen(v) { if (wizardOpen === v) return; wizardOpen = v; for (const fn of fabSubs) { try { fn(v) } catch { /* subscriber gone */ } } }

    // "Installed but not running yet" is a fact about the PROCESS, not about this dialog: it stays
    // true whether the panel is open, closed, or was never opened in this window. The host owns
    // that fact (state.pendingRestart compares the installed files with the running module), so
    // it is fetched once at mount and broadcast — never cached in localStorage, never guessed.
    let pendingRestart = null
    const pendingSubs = new Set()
    function publishPendingRestart(next) {
      const a = pendingRestart ? pendingRestart.from + '>' + pendingRestart.to : ''
      const b = next ? next.from + '>' + next.to : ''
      if (a === b) return
      pendingRestart = next
      for (const fn of pendingSubs) { try { fn(next) } catch { /* subscriber gone */ } }
    }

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
    // GET with query params; this is a local loopback app, not a public HTTP API.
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
      return ({ installing: t.installing, updating: t.updating, replacing: t.replacing, removing: t.removing, enabling: t.enabling, activating: t.activatingTitle, quarantining: t.quarantining })[phase] || t.working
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
.cenv-pending{display:flex;align-items:center;gap:6px;margin:0 16px 8px;padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.5;background:rgba(255,159,0,.12);border:1px solid rgba(255,159,0,.35);color:var(--dsw-alias-label-primary,#1d2129)}
.cenv-fab-badge{position:absolute;top:-2px;right:-2px;min-width:16px;height:16px;border-radius:9px;background:#ff7d00;color:#fff;font-size:10px;line-height:16px;text-align:center;padding:0 4px;font-weight:600}
.cenv-update{padding:2px 10px;font-size:12px;line-height:18px;margin-left:10px;flex:0 0 auto}
`

    function Wizard() {
      const lang = (typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')) ? 'zh' : 'en'
      const t = STRINGS[lang]
      const [phase, setPhase] = useState('hidden')
      const [job, setJob] = useState(null)
      const [error, setError] = useState(null)
      const [health, setHealth] = useState(null)
      const [version, setVersion] = useState(null)
      const [logEntries, setLogEntries] = useState(null)
      const [logFilter, setLogFilter] = useState({})
      const [copied, setCopied] = useState(false)
      const [conflictList, setConflictList] = useState(null)
      const [conflictSel, setConflictSel] = useState({})
      const [envInfo, setEnvInfo] = useState(null)
      const [envSel, setEnvSel] = useState({ cleanStale: false, stopProcesses: false })
      const [pendingAction, setPendingAction] = useState('repair')
      const [selfInfo, setSelfInfo] = useState(null)
      // Left-behind quarantine marker: only present when a previous install was interrupted AND the
      // affected bundles could not be re-enabled automatically. Usually cleared on boot.
      const [quarantineInfo, setQuarantineInfo] = useState(null)
      // "Installed but not running yet" — owned and computed by the host (state.pendingRestart),
      // mirrored here only for rendering. Survives closing the panel because the fact is about the
      // process, not about an open dialog.
      const [pendingUI, setPendingUI] = useState(pendingRestart)
      const logFromRef = useRef('result')
      const pollRef = useRef(null)
      const cardRef = useRef(null)

      const stopPoll = useCallback(() => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null } }, [])

      // Tell the floating icon to hide while this window is open, and to reappear on unmount.
      useEffect(() => { setWizardOpen(phase !== 'hidden') }, [phase])
      useEffect(() => () => setWizardOpen(false), [])

      const dismiss = useCallback(() => {
        stopPoll()
        setPhase('hidden'); setJob(null); setError(null)
      }, [stopPoll])

      // Dependency manager: reconcile the shipped manifest against installed/enabled state.
      // Lists missing (install), wrong-version (repair) and disabled (enable) dependencies and
      // offers one-click fix-all. A failed read (ok:false) is surfaced as an error, never as a
      // false all-clear.
      // Read-only: is a newer manager version published? Drives the update button in the
      // dialog title (next to the version badge), which only renders when one exists.
      const checkSelf = useCallback(async () => {
        setSelfInfo({ checking: true })
        try { setSelfInfo({ ...(await api('self-check')), checking: false }) }
        catch (e) { setSelfInfo({ ok: false, checking: false, reason: String(e?.message || e) }) }
      }, [])

      // Check for a newer manager version as soon as the panel opens: the card header renders
      // an update button only when one is actually published, so the dependency list stays clean.
      const selfCheckedRef = useRef(false)
      useEffect(() => {
        if (phase === 'hidden') { selfCheckedRef.current = false; return }
        if (selfCheckedRef.current) return
        selfCheckedRef.current = true
        checkSelf()
      }, [phase, checkSelf])

      const openHealth = useCallback(async () => {
        setError(null); setHealth(null); setPhase('health')
        try { setHealth(await api('health')) } catch (e) { setError(String(e?.message || e)) }
        checkSelf()
      }, [checkSelf])

      // One dialog, one action: opening the panel loads the live dependency state and offers the
      // single 一键修复 (fix-all) button. There is no separate scan/consent screen any more.
      useEffect(() => {
        const handler = () => { openHealth() }
        openSubs.add(handler)
        const onPending = (v) => setPendingUI(v)
        pendingSubs.add(onPending)
        let cancelled = false
        api('state').then((s) => { if (!cancelled && s.ok) { if (s.version) setVersion(s.version); if (s.quarantine) setQuarantineInfo(s.quarantine); publishPendingRestart(s.pendingRestart || null); if (!s.onboarded && !s.running) openHealth() } }).catch(() => {})
        return () => { cancelled = true; openSubs.delete(handler); pendingSubs.delete(onPending); stopPoll() }
      }, [openHealth, stopPoll])

      // Update the manager's OWN bundle. The update disposes this plugin's fiber mid-flight,
      // so the job id dies with it; completion is detected via the persisted selfUpdate marker
      // exposed by `state` (served by the NEW fiber, survives even a full restart). We poll the
      // job endpoint while the old fiber lives, then fall back to `state` across the swap.
      const runSelfUpdate = useCallback(async (cleanup) => {
        const target = selfInfo?.latest
        if (!target) return
        setPhase('applying'); setError(null); setJob(null)
        try {
          const body = { version: target }
          if (cleanup && cleanup.cleanStale) body.cleanStale = true
          if (cleanup && cleanup.stopProcesses) body.stopProcesses = true
          const res = await post('self-update', body)
          if (!res.ok) throw new Error(res.error || 'self-update failed')
          const id = res.job.id
          setJob(res.job)
          stopPoll()
          let misses = 0
          pollRef.current = setInterval(async () => {
            // While the old fiber is alive its job endpoint reports progress directly.
            try {
              const r = await api('jobs/' + id)
              if (r.ok && r.job) {
                setJob(r.job)
                if (r.job.status === 'done' || r.job.status === 'failed') { stopPoll(); setPhase('result'); return }
                misses = 0
                return
              }
            } catch { /* fiber swap in progress */ }
            // Fall back to the persisted marker (new fiber / after restart).
            try {
              const s = await api('state')
              if (s.ok) {
                if (s.version) setVersion(s.version)
                if (s.pendingRestart) publishPendingRestart(s.pendingRestart)
                const m = s.selfUpdate
                if (m && m.jobId === id && (m.status === 'done' || m.status === 'failed')) {
                  stopPoll()
                  setJob({
                    id, kind: 'self-update', status: m.status, ok: Boolean(m.ok), percent: 100,
                    results: [{ name: 'capyclaw', action: 'version-change', ok: Boolean(m.ok), error: m.error || null, application: m.ok ? 'applied' : 'failed', restartRequired: Boolean(m.restartRequired) }],
                    restartRequired: Boolean(m.restartRequired), error: m.ok ? null : errText(m.error), version: m.to,
                    installedVersion: m.installedVersion || null, runningVersion: m.runningVersion || null,
                  })
                  setPhase('result')
                  return
                }
                if (m && m.jobId === id && m.status === 'running') { misses = 0; return }
              }
            } catch { /* backend restarting */ }
            misses += 1
            // The remove leg disposes the old fiber BEFORE the new one mounts, so during a slow
            // install neither serves the wizard route and every poll misses. Tolerate ~14 min
            // (1200 × 700ms) before giving up; and a timeout is NOT a confirmed failure — the
            // update may have succeeded on disk. Report "unconfirmed, restart to check" instead.
            if (misses > 1200) {
              stopPoll()
              setJob({ id, kind: 'self-update', status: 'failed', ok: false, percent: 100, results: [], error: t.selfTimeout, timeout: true })
              setPhase('result')
            }
          }, 700)
        } catch (e) {
          setError(String(e?.message || e))
          setJob({ kind: 'self-update', status: 'failed', ok: false, percent: 100, results: [], error: String(e?.message || e) })
          setPhase('result')
        }
      }, [selfInfo, stopPoll, t])

      // Same pre-flight as repair: a self-update runs pnpm over the whole profile, so a helper
      // holding files under node_modules (the ERR_PNPM_EPERM case) or failed-install leftovers
      // break it the same way. Conflicts do not apply here, so only the cleanup is offered.
      const startSelfUpdate = useCallback(async () => {
        try {
          const p = await api('preflight')
          const stale = p.ok ? (p.stale || []) : []
          const processes = p.ok ? (p.processes || []) : []
          if (stale.length || processes.length) {
            setPendingAction('self-update')
            setConflictList([])
            setConflictSel({})
            setEnvInfo({ stale, processes, bytes: p.bytes || 0 })
            setEnvSel({ cleanStale: stale.length > 0, stopProcesses: processes.length > 0 })
            setPhase('conflicts')
            return
          }
        } catch { /* detection unavailable: proceed; the update error surfaces with options */ }
        await runSelfUpdate({})
      }, [runSelfUpdate])

      const recheck = useCallback(async () => {
        setError(null); setHealth(null)
        try { const h = await api('health'); setHealth(h); if (h?.version) setVersion(h.version) } catch (e) { setError(String(e?.message || e)) }
      }, [])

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
      const runRepairJob = useCallback(async (confirmDisable, cleanup) => {
        setPhase('applying'); setError(null); setJob(null)
        try {
          const body = {}
          if (confirmDisable && confirmDisable.length) body.confirmDisable = confirmDisable
          if (cleanup && cleanup.cleanStale) body.cleanStale = true
          if (cleanup && cleanup.stopProcesses) body.stopProcesses = true
          const res = await post('repair', body)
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
          const p = await api('preflight')
          if (p.ok) {
            const conflicts = p.conflicts || []
            const stale = p.stale || []
            const processes = p.processes || []
            // Ask once, before anything is touched. An environment with nothing to report skips
            // the prompt entirely (no pointless dialog on every repair).
            if (conflicts.length || stale.length || processes.length) {
              setPendingAction('repair')
              setConflictList(conflicts)
              setConflictSel(Object.fromEntries(conflicts.map((x) => [x.name, true])))
              setEnvInfo({ stale, processes, bytes: p.bytes || 0 })
              setEnvSel({ cleanStale: stale.length > 0, stopProcesses: processes.length > 0 })
              setPhase('conflicts')
              return
            }
          }
        } catch { /* detection unavailable: proceed; failures surface with options */ }
        await runRepairJob([])
      }, [runRepairJob])

      const confirmConflicts = useCallback(async () => {
        const names = (conflictList || []).filter((x) => conflictSel[x.name]).map((x) => x.name)
        if (pendingAction === 'self-update') { await runSelfUpdate(envSel); return }
        await runRepairJob(names, envSel)
      }, [conflictList, conflictSel, pendingAction, envSel, runRepairJob, runSelfUpdate])

      useEffect(() => {
        if (phase === 'hidden') return
        const onKey = (e) => { if (e.key === 'Escape') dismiss() }
        window.addEventListener('keydown', onKey)
        if (cardRef.current) cardRef.current.focus()
        return () => window.removeEventListener('keydown', onKey)
      }, [phase, dismiss])

      // Every failed item offers a concrete "retry" option: re-run the one-click repair (or, for
      // a failed self-update, reopen the dependency view). Repair is idempotent — items already
      // fixed become "keep", so retrying only re-attempts what is still broken.
      const retryJob = useCallback(() => {
        if (job?.kind === 'self-update') return openHealth()
        return startRepair()
      }, [job, startRepair, openHealth])

      if (phase === 'hidden') return null

      let body
      if (phase === 'health') {
        const disabled = health?.disabled || []
        const missing = health?.missing || []
        const orphans = health?.orphans || []
        const outOfScope = health?.outOfScope || []
        const mismatch = health?.mismatch || []
        const pending = health?.pending || []
        const blocked = health?.blocked || []
        const optionalMissing = health?.optionalNotInstalled || []
        const providedMembers = health?.provided || []
        const duplicates = health?.duplicates || []
        const localProvider = health?.localProvider || []
        const runningCount = (health?.running || []).length
        const itemByName = {}
        for (const it of (health?.items || [])) itemByName[it.name] = it
        const needsRepair = Boolean(health?.needsRepair)
        const needsActivate = Boolean(health?.needsActivate)
        const firstRun = Boolean(health?.firstRun)
        body = h('div', null,
          h('p', { className: 'cenv-hint' }, firstRun ? t.firstRunHint : t.healthHint),
          quarantineInfo?.pendingRestore?.length
            ? h('div', { className: 'cenv-note' }, t.quarantineRestoreFailed + ' ' + quarantineInfo.pendingRestore.join(', '))
            : null,
          error ? h('div', { className: 'cenv-block' }, t.error + ': ' + error) : null,
          !health ? h('div', { className: 'cenv-center' }, h('div', { className: 'cenv-spin' }))
            : !health.ok ? h('div', { className: 'cenv-block' }, t.healthUnavailable + ' ' + errText(health.error))
            : (health.total || 0) === 0 ? h('div', { className: 'cenv-note' }, t.noPlugins)
            : h('div', null,
              h('div', { className: 'cenv-note' }, t.running + ': ' + runningCount + ' · ' + t.pendingLabel + ': ' + pending.length + ' · ' + t.notEnabled + ': ' + disabled.length + ' · ' + t.notInstalled + ': ' + missing.length + ' · ' + t.mismatch + ': ' + mismatch.length + (orphans.length ? ' · ' + t.orphanLabel + ': ' + orphans.length : '')),
              health.livenessVerified === false ? h('div', { className: 'cenv-note' }, t.livenessUnverified) : null,
              optionalMissing.length ? h('div', { className: 'cenv-note' }, t.optionalHint + ' ' + optionalMissing.join(', ')) : null,
              duplicates.length ? h('div', { className: 'cenv-block' }, t.duplicateHint + ' ' + duplicates.join(', ')) : null,
              providedMembers.length ? h('div', { className: 'cenv-note' }, t.providedHint + ' ' + providedMembers.join(', ')) : null,
              localProvider.length ? h('div', { className: 'cenv-note' }, t.localProviderHint + ' ' + localProvider.map((r) => r.name + '(' + (r.members || []).length + ')').join(', ')) : null,
              !needsRepair && !needsActivate ? h('div', { className: 'cenv-note' }, t.allRunning) : null,
              orphans.length ? h('div', { className: 'cenv-hint', style: { margin: '10px 0 6px' } }, t.orphanHint) : null,
              orphans.map((n) => h('div', { className: 'cenv-row', key: 'o-' + n },
                h('span', { className: 'cenv-badge upgrade' }, t.orphanLabel),
                h('span', { className: 'cenv-name' }, n, itemByName[n]?.current ? h('span', { className: 'cenv-spec' }, '  ' + itemByName[n].current) : null))),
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
                  it.local ? h('span', { className: 'cenv-badge' }, t.localLink) : null)
              }),
              pending.length ? h('div', { className: 'cenv-hint', style: { margin: '10px 0 6px' } }, t.pendingHint) : null,
              pending.map((n) => {
                const it = itemByName[n] || {}
                return h('div', { className: 'cenv-row', key: 'p-' + n },
                  h('span', { className: 'cenv-badge upgrade' }, t.pendingLabel),
                  h('span', { className: 'cenv-name' }, n,
                    it.fiberPhase === 'failed' ? h('span', { className: 'cenv-spec' }, '  ' + t.failedStart + (it.diagnostic ? ': ' + errText(it.diagnostic) : ''))
                      : it.entryIds && it.entryIds.length === 0 ? h('span', { className: 'cenv-spec' }, '  ' + t.noEntryHint)
                        : it.fiberPhase ? h('span', { className: 'cenv-spec' }, '  ' + it.fiberPhase) : null),
                  it.local ? h('span', { className: 'cenv-badge' }, t.localLink) : null)
              }),
              blocked.length ? h('div', { className: 'cenv-note' }, t.blockedHint + ' ' + blocked.map((b) => b.name).join(', ')) : null,
              outOfScope.length ? h('div', { className: 'cenv-hint', style: { margin: '12px 0 6px' } }, t.outOfScopeHint) : null,
              outOfScope.length ? h('div', { className: 'cenv-scope' }, outOfScope.map((entry) => {
                const reason = entry.reason === 'out-of-scope' ? t.scopeOutOfScope
                  : entry.reason === 'machine-local' ? t.scopeMachineLocal
                    : entry.reason === 'self' ? t.scopeSelf
                      : entry.reason === 'not-installed' ? t.scopeNotInstalled
                        : entry.reason === 'required-by-kept' ? t.scopeRequiredBy + ' ' + (entry.because || []).join(', ')
                          : entry.reason
                return h('div', { className: 'cenv-row', key: 's-' + entry.name },
                  h('span', { className: 'cenv-badge' }, '—'),
                  h('span', { className: 'cenv-name' }, entry.name, h('span', { className: 'cenv-spec' }, '  ' + reason)))
              })) : null,
            ),
        )
      } else if (phase === 'applying') {
        const items = job?.items || {}
        body = h('div', null,
          h('div', null, job?.kind === 'enable' ? t.enablingTitle : job?.kind === 'repair' ? t.repairingTitle : job?.kind === 'activate' ? t.activatingTitle : job?.kind === 'self-update' ? t.selfUpdatingTitle : t.applying),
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
        const isSelf = job?.kind === 'self-update'
        // "installed" and "running" are two different things: the ESM loader keeps the old module
        // instance alive until the host restarts, so a finished install is NOT a finished update.
        const restartPending = Boolean(isSelf && job?.restartRequired && job?.runningVersion && job?.installedVersion && job.runningVersion !== job.installedVersion)
        const failedResults = (job?.results || []).filter((r) => !r.ok)
        body = h('div', null,
          h('div', { className: 'cenv-title', style: { marginBottom: 8 } }, ok ? (isEnable ? t.enableDone : isRepair ? t.repairDone : isActivate ? t.activateDone : isSelf ? (restartPending ? t.selfInstalledPending : t.selfUpdateDone) : t.done) : (isEnable ? t.enableFailed : isRepair ? t.repairFailed : isActivate ? t.activateFailed : isSelf ? (job?.timeout ? t.selfTimeoutTitle : t.selfUpdateFailed) : t.failed)),
          ok && isSelf && job?.version ? h('div', { className: 'cenv-note' }, t.selfUpdatedTo + ' v' + job.version) : null,
          job?.timeout ? h('div', { className: 'cenv-note' }, t.selfTimeout) : null,
          error ? h('div', { className: 'cenv-block' }, t.error + ': ' + error) : null,
          restartPending
            ? h('div', { className: 'cenv-note' }, `${t.restartToRun} (${job.runningVersion} → ${job.installedVersion})`)
            : job?.restartRequired ? h('div', { className: 'cenv-note' }, t.restart) : null,
          failedResults.length ? h('div', { className: 'cenv-hint', style: { margin: '8px 0 4px' } }, t.manualTitle) : null,
          failedResults.map((r) => {
            const kind = r.manual?.kind
            const hint = kind === 'stop-bundle' ? t.stopBundleHint
              : kind === 'registry' ? t.registryHint
                : kind === 'restart' ? t.restartHint
                  : kind === 'blocked' ? t.blockedManual
                    : kind === 'cleanup' ? t.cleanupHint
                      : kind === 'lock' ? t.lockHint
                        : kind === 'conflict' ? (r.manual?.service === 'deepseekAccount' ? t.conflictAccountHint : t.conflictHint)
                          : t.retryHint
            return h('div', { className: 'cenv-block cenv-manual', key: r.name },
              h('div', { className: 'cenv-manual-head' }, r.name + ': ' + errText(r.error)),
              h('div', { className: 'cenv-manual-hint' }, hint),
              h('div', { className: 'cenv-manual-actions' },
                h('button', { className: 'cenv-btn primary', onClick: retryJob }, t.retryItem),
                h('button', { className: 'cenv-btn', onClick: () => openLog('result', { name: r.name }) }, t.itemLog)),
            )
          }),
        )
      } else if (phase === 'conflicts') {
        // One dialog for both prompts: plugins that must be disabled, failed-install leftovers to
        // remove, and processes holding files under node_modules. Everything here is opt-in, and
        // the server re-scans at execute time — these are booleans, not paths or pids.
        const staleList = envInfo?.stale || []
        const procList = envInfo?.processes || []
        const bytesMb = Math.max(0, Math.round((envInfo?.bytes || 0) / 1048576))
        const conflictRows = pendingAction === 'self-update' ? [] : (conflictList || [])
        body = h('div', null,
          h('p', { className: 'cenv-hint' }, t.preflightHint),
          error ? h('div', { className: 'cenv-block' }, t.error + ': ' + error) : null,
          conflictRows.length
            ? conflictRows.map((c) => h('label', { className: 'cenv-row', key: c.name, style: { display: 'flex', gap: 8, alignItems: 'flex-start' } },
              h('input', { type: 'checkbox', checked: Boolean(conflictSel[c.name]), onChange: (ev) => setConflictSel((s) => ({ ...s, [c.name]: ev.target.checked })), style: { marginTop: 3 } }),
              h('span', { style: { flex: 1 } },
                h('span', { className: 'cenv-name' }, c.name),
                h('span', { className: 'cenv-badge', style: { marginLeft: 6 } }, c.kind === 'service-takeover' ? t.conflictTakeover : t.conflictSuperseded),
                h('div', { className: 'cenv-spec' }, c.reason || ''))))
            : (pendingAction === 'self-update' ? null : h('div', { className: 'cenv-note' }, t.noConflictItem)),
          staleList.length
            ? h('label', { className: 'cenv-row', key: '@stale', style: { display: 'flex', gap: 8, alignItems: 'flex-start' } },
              h('input', { type: 'checkbox', checked: Boolean(envSel.cleanStale), onChange: (ev) => setEnvSel((s) => ({ ...s, cleanStale: ev.target.checked })), style: { marginTop: 3 } }),
              h('span', { style: { flex: 1 } },
                h('span', { className: 'cenv-name' }, t.staleLabel),
                h('span', { className: 'cenv-badge', style: { marginLeft: 6 } }, staleList.length + ' · ' + bytesMb + ' MB'),
                h('div', { className: 'cenv-spec' }, t.staleHint),
                h('div', { className: 'cenv-spec' }, staleList.slice(0, 4).map((x) => x.name).join(', ') + (staleList.length > 4 ? ' …' : ''))))
            : null,
          procList.length
            ? h('label', { className: 'cenv-row', key: '@proc', style: { display: 'flex', gap: 8, alignItems: 'flex-start' } },
              h('input', { type: 'checkbox', checked: Boolean(envSel.stopProcesses), onChange: (ev) => setEnvSel((s) => ({ ...s, stopProcesses: ev.target.checked })), style: { marginTop: 3 } }),
              h('span', { style: { flex: 1 } },
                h('span', { className: 'cenv-name' }, t.procLabel),
                h('span', { className: 'cenv-badge', style: { marginLeft: 6 } }, String(procList.length)),
                h('div', { className: 'cenv-spec' }, t.procHint),
                h('div', { className: 'cenv-spec' }, procList.slice(0, 6).map((x) => x.pid + ' ' + x.name).join(', ') + (procList.length > 6 ? ' …' : ''))))
            : null,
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

      // One capability only: the single 一键修复 (fix-all) button. It stays disabled when the
      // manifest is already reconciled or the state could not be read.
      const footer = phase === 'health'
        ? h('div', { className: 'cenv-foot' },
            h('button', { className: 'cenv-btn primary', disabled: !health?.ok || (!health?.needsRepair && !health?.needsActivate), onClick: startRepair }, t.repair))
        : phase === 'applying'
            ? h('div', { className: 'cenv-foot' }, job?.kind === 'self-update' ? h('span', { className: 'cenv-hint' }, t.selfUpdateHint) : h('button', { className: 'cenv-btn', onClick: cancelAll }, t.cancelAll))
            : phase === 'result'
              ? h('div', { className: 'cenv-foot' },
                  h('button', { className: 'cenv-btn', onClick: openHealth }, t.health),
                  h('button', { className: 'cenv-btn', onClick: () => openLog('result', { jobId: job?.id }) }, t.viewLog),
                  h('button', { className: 'cenv-btn', onClick: retryJob }, t.retryItem),
                  h('button', { className: 'cenv-btn primary', onClick: dismiss }, t.close))
              : phase === 'conflicts'
                ? h('div', { className: 'cenv-foot' },
                    h('button', { className: 'cenv-btn', onClick: () => setPhase('health') }, t.cleanCancel),
                    h('button', { className: 'cenv-btn', onClick: () => (pendingAction === 'self-update' ? runSelfUpdate({}) : runRepairJob([])) }, t.cleanSkip),
                    h('button', {
                      className: 'cenv-btn primary',
                      // Enabled as soon as any one item is selected: disabling a conflict, cleaning
                      // leftovers, or stopping a holder are each enough to make progress. It is also
                      // enabled with nothing selected when the only obstacle is a file-holding
                      // process, because the install takes those over automatically.
                      disabled: !(conflictList || []).some((c) => conflictSel[c.name])
                        && !(envSel.cleanStale && (envInfo?.stale || []).length)
                        && !(envSel.stopProcesses && (envInfo?.processes || []).length)
                        && !(envInfo?.processes || []).length,
                      onClick: confirmConflicts,
                    }, t.cleanContinue))
                : phase === 'log'
                  ? h('div', { className: 'cenv-foot' },
                      h('button', { className: 'cenv-btn', onClick: () => setPhase(logFromRef.current) }, t.back),
                      h('button', { className: 'cenv-btn primary', disabled: !logEntries || logEntries.length === 0, onClick: copyLog }, copied ? t.copied : t.copyLog))
                  : null

      // A newer manager version is published and nothing is running: the dialog title offers
      // the update right next to the version badge (self-update is the only entry point).
      const updateAvailable = Boolean(selfInfo && !selfInfo.checking && selfInfo.ok && selfInfo.updatable && !job)

      return h('div', { className: 'cenv-root' },
        h('div', { className: 'cenv-card', ref: cardRef, tabIndex: -1, role: 'dialog', 'aria-modal': true },
          h('div', { className: 'cenv-head' },
            h('span', { className: 'cenv-title' },
              phase === 'conflicts' ? t.preflightTitle
                : phase === 'log' ? t.logTitle
                  : phase === 'applying' ? (job?.kind === 'enable' ? t.enablingTitle : job?.kind === 'repair' ? t.repairingTitle : job?.kind === 'activate' ? t.activatingTitle : job?.kind === 'self-update' ? t.selfUpdatingTitle : t.applying)
                    : phase === 'result' ? (job?.kind === 'enable' ? (job?.ok ? t.enableDone : t.enableFailed) : job?.kind === 'repair' ? (job?.ok ? t.repairDone : t.repairFailed) : job?.kind === 'activate' ? (job?.ok ? t.activateDone : t.activateFailed) : job?.kind === 'self-update' ? (job?.ok ? t.selfUpdateDone : t.selfUpdateFailed) : (job?.ok ? t.done : t.failed))
                      : t.healthTitle,
              version ? h('span', { className: 'cenv-ver' }, 'v' + version) : null,
              updateAvailable
                ? h('button', { className: 'cenv-btn primary cenv-update', onClick: startSelfUpdate, title: t.selfNewAvailable + ' v' + (selfInfo.latest || '') }, t.selfUpdateNow)
                : null),
            h('button', { className: 'cenv-x', onClick: dismiss, 'aria-label': t.close }, '×')),
          // Persistent, not a toast: an installed-but-not-running build stays true until the user
          // restarts, so the statement must not vanish when the panel is closed or the page reloads.
          pendingUI
            ? h('div', { className: 'cenv-pending', role: 'status' },
                t.pendingRestartBar.replace('{to}', pendingUI.to || '?').replace('{from}', pendingUI.from || '?'))
            : null,
          h('div', { className: 'cenv-body' }, body),
          footer,
        ))
    }

    function FloatingIcon() {
      const lang = (typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')) ? 'zh' : 'en'
      const t = STRINGS[lang]
      const [hide, setHide] = useState(wizardOpen)
      // A restart-pending build is a live fact about this process, so the closed panel still has to
      // advertise it — otherwise the user sees a normal icon and assumes the update did nothing.
      const [pending, setPending] = useState(pendingRestart)
      useEffect(() => { const fn = (v) => setHide(v); fabSubs.add(fn); return () => { fabSubs.delete(fn) } }, [])
      useEffect(() => { const fn = (v) => setPending(v); pendingSubs.add(fn); return () => { pendingSubs.delete(fn) } }, [])
      if (hide) return null
      return h('button', { className: 'cenv-fab', onClick: requestOpen, title: pending ? (STRINGS[lang].pendingRestartBar.replace('{to}', pending.to || '?').replace('{from}', pending.from || '?')) : t.dock, 'aria-label': t.dock },
        h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('path', { d: 'M21 8l-9-5-9 5 9 5 9-5z' }),
          h('path', { d: 'M3 8v8l9 5 9-5V8' }),
          h('path', { d: 'M12 13v8' })),
        pending ? h('span', { className: 'cenv-fab-badge', 'aria-hidden': true }, '↻') : null)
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