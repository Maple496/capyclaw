/**
 * 展示墙选择器页（portal-hud 内置空态）：
 *  - 从主区舞台 /__portal_hud__/state 读已注册的工作台类型（类型无关，不硬编码清单）；
 *  - 点选 → POST /__portal_hud__/claim 显式认领会话模式（explicit），舞台随后收掉墙、摆出真实工作台；
 *  - 舞台换会话时 postMessage 通知本页（retarget）：立即回 ack，再按新会话重取清单；
 *  - 清单为空 / 读失败 → 保留可见提示并**自动重试**：/state 是「此刻探活通不通」的快照，
 *    插件更新或宿主抖动那一下可能只探到墙自己；舞台不会替本页重载（只在换会话时
 *    postMessage），所以一次探空若就定局，页面会永久空白、只能刷新/重启才回来。
 *
 * 本页由 portal-hud 宿主半在 /__portal_hud__/wall/ 前缀下 serve，永远与舞台同源同进程，
 * 不存在 standalone 形态；state 取不到只可能是宿主抖动，降级为提示，不报错。
 */
(function () {
  'use strict'

  /* The iframe cannot inherit host CSS variables; mirror the live host palette explicitly. */
  var THEME_MAP = [
    ['--paper', '--dsw-alias-bg-base'],
    ['--card', '--dsw-alias-bg-layer-1'],
    ['--ink', '--dsw-alias-label-primary'],
    ['--muted', '--dsw-alias-label-secondary'],
    ['--line', '--dsw-alias-border-l2'],
    ['--accent', '--dsw-alias-brand-primary'],
    ['--warn', '--dsw-alias-state-warn-label'],
    ['--ok', '--dsw-alias-state-success-primary'],
  ]
  var themeObserver = null

  function syncTheme() {
    try {
      if (!window.parent || window.parent === window) return
      var doc = window.parent.document
      if (!doc || !doc.body) return
      var bodyStyle = window.parent.getComputedStyle(doc.body)
      var htmlStyle = window.parent.getComputedStyle(doc.documentElement)
      var root = document.documentElement
      var found = false
      for (var i = 0; i < THEME_MAP.length; i++) {
        var value = bodyStyle.getPropertyValue(THEME_MAP[i][1]).trim()
          || htmlStyle.getPropertyValue(THEME_MAP[i][1]).trim()
        if (value) { root.style.setProperty(THEME_MAP[i][0], value); found = true }
      }
      if (found) {
        var dark = doc.body.hasAttribute('data-ds-dark-theme') || doc.documentElement.hasAttribute('data-ds-dark-theme')
        root.style.colorScheme = dark ? 'dark' : 'light'
      }
    } catch (err) { /* Independent or isolated preview keeps the CSS fallback palette. */ }
  }

  function watchTheme() {
    try {
      if (!window.parent || window.parent === window || typeof MutationObserver === 'undefined') return
      var doc = window.parent.document
      if (!doc || !doc.body) return
      if (themeObserver) themeObserver.disconnect()
      themeObserver = new MutationObserver(syncTheme)
      themeObserver.observe(doc.body, { attributes: true, attributeFilter: ['style', 'data-ds-dark-theme', 'class'] })
      themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['style', 'data-ds-dark-theme', 'class'] })
    } catch (err) { /* Independent or isolated preview keeps the CSS fallback palette. */ }
  }

  syncTheme()
  watchTheme()
  window.addEventListener('load', function () { syncTheme(); watchTheme() })
  window.addEventListener('pagehide', function () {
    clearRetry()
    if (themeObserver) { themeObserver.disconnect(); themeObserver = null }
  })
  /* 与 service-host 的会话段规则一致：/s/<sid>（sid 字母数字开头，可含 . _ ~ -）。 */
  var SESSION_RE = /\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/
  var STATE_URL = '/__portal_hud__/state'
  var CLAIM_URL = '/__portal_hud__/claim'

  /* 空清单/读失败的重试节奏；单次请求的超时（宿主卡住时别让页面永远等）。 */
  var RETRY_MS = 2500
  var STATE_TIMEOUT_MS = 8000

  var cardsEl = document.getElementById('cards')
  var statusEl = document.getElementById('status')
  var sid = currentSid()
  var busy = false
  var locked = false
  var retryTimer = null
  /* 取清单的世代号：重试 / 换会话 / 回到可见可能叠在一起，只让最新那一拍落屏。 */
  var loadSeq = 0

  function clearRetry() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
  }

  function scheduleRetry() {
    if (retryTimer) return
    retryTimer = setTimeout(function () { retryTimer = null; loadState() }, RETRY_MS)
  }

  function currentSid() {
    var m = SESSION_RE.exec(location.pathname)
    return m ? m[1] : ''
  }

  function setStatus(text, tone) {
    statusEl.textContent = text || ''
    statusEl.className = 'status' + (tone ? ' status-' + tone : '')
  }

  /* 画卡片；返回「这一屏有没有可选的工作台」，调用方据此决定要不要自动重试。
   * 只有真画出卡片时才清状态行 —— 空清单的提示不能被「读取成功」顺手抹掉。 */
  function render(surfaces) {
    cardsEl.textContent = ''
    var others = surfaces.filter(function (row) {
      /* 滤掉墙自己（内置行 slug='wall'；历史独立套件 wall-workbench 的残留行也一并滤）。 */
      return row && row.slug !== 'wall' && row.id !== 'wall-workbench'
    })
    if (!others.length) {
      setStatus('当前 profile 没有注册其他工作台。安装相应套件（如 ppt-suite / browser-suite）后刷新；本页也会自动重试。', 'warn')
      return false
    }
    if (!locked) setStatus('')
    others.forEach(function (row) {
      var card = document.createElement('button')
      card.type = 'button'
      card.className = 'card'
      card.dataset.kind = row.slug
      var title = document.createElement('span')
      title.className = 'card-title'
      title.textContent = row.title || row.slug
      var slug = document.createElement('span')
      slug.className = 'card-slug'
      slug.textContent = row.slug
      card.appendChild(title)
      card.appendChild(slug)
      card.addEventListener('click', function () { choose(row.slug, card) })
      cardsEl.appendChild(card)
    })
    /* 已认领后重画（如空态重试回来的那一拍）：新按钮默认是启用的，这里补上锁定。 */
    if (locked) lockCards()
    return true
  }

  function lockCards() {
    locked = true
    var cards = cardsEl.querySelectorAll('.card')
    for (var i = 0; i < cards.length; i++) cards[i].disabled = true
  }

  function unlockCards() {
    locked = false
    var cards = cardsEl.querySelectorAll('.card')
    for (var i = 0; i < cards.length; i++) cards[i].disabled = false
  }

  function choose(kind, card) {
    if (busy || locked) return
    busy = true
    card.classList.add('card-busy')
    setStatus('正在锁定「' + kind + '」…')
    fetch(CLAIM_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sid: sid, kind: kind }),
    }).then(function (res) {
      return res.json().catch(function () { return { ok: false, error: '响应不是 JSON' } })
    }).then(function (result) {
      busy = false
      card.classList.remove('card-busy')
      if (result && result.ok) {
        lockCards()
        if (result.skipped) {
          setStatus('已选择「' + kind + '」（没有会话模式底座，未启用锁定）。', 'warn')
        } else {
          setStatus('已锁定「' + kind + '」。主区将切换到对应工作台。', 'ok')
        }
      } else if (result && result.lockedTo) {
        setStatus('本会话已固化为「' + result.lockedTo + '」，不能再选「' + kind + '」。请新开一个会话。', 'warn')
      } else {
        setStatus('认领失败：' + ((result && result.error) || '未知错误'), 'warn')
      }
    }).catch(function (err) {
      busy = false
      card.classList.remove('card-busy')
      setStatus('认领请求失败：' + (err && err.message ? err.message : err), 'warn')
    })
  }

  function loadState() {
    clearRetry()
    var seq = ++loadSeq
    var url = STATE_URL + (sid ? '?sid=' + encodeURIComponent(sid) : '')
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null
    var watchdog = ctrl ? setTimeout(function () { ctrl.abort() }, STATE_TIMEOUT_MS) : null
    function settle() { if (watchdog) { clearTimeout(watchdog); watchdog = null } }
    return fetch(url, ctrl ? { signal: ctrl.signal } : undefined).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return res.json()
    }).then(function (data) {
      settle()
      if (seq !== loadSeq) return /* 旧的一拍晚到：不落屏、也不排重试（最新那拍自己会排） */
      var drew = render((data && data.surfaces) || [])
      /* 没画出卡片 = 这一拍没探到工作台（可能只是宿主抖动/正在更新）：留住提示，稍后再取。 */
      if (!drew) scheduleRetry()
    }).catch(function (err) {
      settle()
      if (seq !== loadSeq) return
      cardsEl.textContent = ''
      var timedOut = !!(err && err.name === 'AbortError')
      setStatus(timedOut
        ? '读取已注册的工作台超时（主区舞台暂不可用）。本页会自动重试；也可以稍后刷新。'
        : '读不到已注册的工作台（主区舞台暂不可用）。本页会自动重试；也可以稍后刷新。', 'warn')
      scheduleRetry()
    })
  }

  /* 舞台 retarget：同工作台换会话不重载 iframe，只 postMessage。
   * 必须立刻回 ack（父侧 600ms 无 ack 会硬重载），再按新会话重取清单。 */
  window.addEventListener('message', function (e) {
    if (e.origin !== location.origin) return
    var d = e.data
    if (!d || d.type !== 'capyclaw:workbench:session') return
    sid = String(d.sid || '')
    if (e.source && typeof e.source.postMessage === 'function') {
      e.source.postMessage({ type: 'capyclaw:workbench:session-ack', sid: sid }, location.origin)
    }
    unlockCards()
    setStatus('')
    loadState()
  })

  /* 回到可见：补取一次清单。注册表是宿主当前状态的快照——新装/新挂载的工作台
   * 不会自己冒到已经画好的卡片里；只在「还没卡片」时补取的话，新 app 只能靠
   * 整页刷新才出现（2026-12-07 实测：demo 挂上后旧页面一直看不到）。
   * 已有卡片也补取；正在认领（card-busy）时不打扰，避免洗掉等待态。 */
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return
    if (cardsEl.querySelector('.card-busy')) return
    loadState()
  })

  loadState()
})()
