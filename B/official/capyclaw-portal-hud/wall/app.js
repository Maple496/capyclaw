/**
 * 展示墙选择器页（portal-hud 内置空态）：
 *  - 从主区舞台 /__portal_hud__/state 读已注册的工作台类型（类型无关，不硬编码清单）；
 *  - 点选 → POST /__portal_hud__/claim 显式认领会话模式（explicit），舞台随后收掉墙、摆出真实工作台；
 *  - 舞台换会话时 postMessage 通知本页（retarget）：立即回 ack，再按新会话重取清单。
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
    if (themeObserver) { themeObserver.disconnect(); themeObserver = null }
  })
  /* 与 service-host 的会话段规则一致：/s/<sid>（sid 字母数字开头，可含 . _ ~ -）。 */
  var SESSION_RE = /\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/
  var STATE_URL = '/__portal_hud__/state'
  var CLAIM_URL = '/__portal_hud__/claim'

  var cardsEl = document.getElementById('cards')
  var statusEl = document.getElementById('status')
  var sid = currentSid()
  var busy = false
  var locked = false

  function currentSid() {
    var m = SESSION_RE.exec(location.pathname)
    return m ? m[1] : ''
  }

  function setStatus(text, tone) {
    statusEl.textContent = text || ''
    statusEl.className = 'status' + (tone ? ' status-' + tone : '')
  }

  function render(surfaces) {
    cardsEl.textContent = ''
    var others = surfaces.filter(function (row) {
      /* 滤掉墙自己（内置行 slug='wall'；独立套件 wall-workbench 也一并滤）。 */
      return row && row.slug !== 'wall' && row.id !== 'wall-workbench'
    })
    if (!others.length) {
      setStatus('当前 profile 没有注册其他工作台。安装相应套件（如 ppt-suite / browser-suite）后刷新。', 'warn')
      return
    }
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
    var url = STATE_URL + (sid ? '?sid=' + encodeURIComponent(sid) : '')
    return fetch(url).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return res.json()
    }).then(function (data) {
      render((data && data.surfaces) || [])
      if (!locked) setStatus('')
    }).catch(function () {
      cardsEl.textContent = ''
      setStatus('读不到已注册的工作台（主区舞台暂不可用）。请稍后刷新。', 'warn')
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

  loadState()
})()
