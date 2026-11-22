/**
 * 展示墙选择器页：
 *  - 从主区舞台 /__portal_hud__/state 读已注册的工作台类型（类型无关，不硬编码清单）；
 *  - 点选 → POST claim 显式认领会话模式（explicit），舞台随后收掉墙、摆出真实工作台；
 *  - 舞台换会话时 postMessage 通知本页（retarget）：立即回 ack，再按新会话重取清单。
 *
 * standalone（无 portal-hud）时 state 取不到 → 降级为提示，不报错。
 */
(function () {
  'use strict'

  /* 与 service-host 的会话段规则一致：/s/<sid>（sid 字母数字开头，可含 . _ ~ -）。 */
  var SESSION_RE = /\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/

  var cardsEl = document.getElementById('cards')
  var statusEl = document.getElementById('status')
  var sid = currentSid()
  var busy = false
  var locked = false

  function currentSid() {
    var m = SESSION_RE.exec(location.pathname)
    return m ? m[1] : ''
  }

  /* 挂载前缀 = 去掉会话段的路径（embedded: /capyclaw/wall；standalone: ''）。 */
  function mountBase() {
    return location.pathname.replace(SESSION_RE, '').replace(/\/$/, '')
  }

  function setStatus(text, tone) {
    statusEl.textContent = text || ''
    statusEl.className = 'status' + (tone ? ' status-' + tone : '')
  }

  function claimUrl() {
    return mountBase() + (sid ? '/s/' + encodeURIComponent(sid) : '') + '/claim'
  }

  function render(surfaces) {
    cardsEl.textContent = ''
    var others = surfaces.filter(function (row) {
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
    fetch(claimUrl(), {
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
          setStatus('已选择「' + kind + '」（standalone 形态没有会话模式底座，未启用锁定）。', 'warn')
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
    var url = '/__portal_hud__/state' + (sid ? '?sid=' + encodeURIComponent(sid) : '')
    return fetch(url).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return res.json()
    }).then(function (data) {
      render((data && data.surfaces) || [])
      if (!locked) setStatus('')
    }).catch(function () {
      cardsEl.textContent = ''
      setStatus('读不到已注册的工作台（standalone 形态没有主区舞台注册信息）。请在 DSH 宿主内打开本页。', 'warn')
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