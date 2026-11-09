/**
 * 浏览器操控工作台前端（无框架无构建）。
 *
 * 两条数据通道：
 *   1. /api/live（SSE）推当前活动页的 JPEG 帧 —— 画面是「真」的，不是 1.2s 轮询截图；
 *   2. /api/input（POST）把侧栏里的鼠标/滚轮/键盘回放成页面里的真实输入。
 * 其余（状态、日志、快照、导航）都走 /api/*，与 AI 的 browser_* 工具共用同一引擎实例。
 *
 * 窄栏（DSH 右侧边栏）与宽窗口共用同一份布局：@media 只在细节上收边。
 */
(function () {
  'use strict'

  var $ = function (id) { return document.getElementById(id) }
  var els = {
    engine: $('badge-engine'), mode: $('badge-mode'), counters: $('counters'),
    tabs: $('tabs'), log: $('log'), snapshot: $('snapshot'),
    stage: $('stage'), frame: $('frame'), placeholder: $('placeholder'), hint: $('hint'),
    urlInput: $('url-input'), kbd: $('kbd'),
    btnOpen: $('btn-open'), btnBack: $('btn-back'), btnForward: $('btn-forward'), btnReload: $('btn-reload'),
    btnDemo: $('btn-demo'), btnSnapshot: $('btn-snapshot'), btnClose: $('btn-close'), btnHeadless: $('btn-headless'),
  }

  var state = {
    running: false,
    headless: false,
    frameW: 1280,
    frameH: 800,
    lastFrameAt: 0,
    hasFrame: false,
    fallbackTimer: null,
    statusBusy: false,
    nudgeTimer: null,
  }

  /* ---------- 基础请求 ---------- */

  /* 端点跟着页面走：embedded 在 /capyclaw/browser/，standalone 在 /，
   * 同一份 UI 不用知道基建把服务放在哪。 */
  var API_ROOT = new URL('.', document.baseURI).pathname
  function apiPath(path) { return API_ROOT + String(path).replace(/^\//, '') }

  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (r) { return r.json() }).then(function (data) {
      if (data && data.ok === false && data.error) {
        alert('[' + (data.error.code || 'ERROR') + '] ' + data.error.message +
          (data.error.hint ? '\n' + data.error.hint : ''))
      }
      return data
    }).catch(function (e) { alert('请求失败: ' + e.message) })
  }

  /** 输入是高频通道：失败静默（画面照常，下一次事件会补上）。 */
  function sendInput(payload) {
    return fetch(apiPath('/api/input'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(function () {})
  }

  /* ---------- 实时画面 ---------- */

  function showFrame() {
    if (state.hasFrame) return
    state.hasFrame = true
    els.placeholder.hidden = true
    els.frame.classList.add('on')
    els.hint.hidden = false
    /* 提示只在第一帧后露 5 秒，之后让位给画面本身。 */
    setTimeout(function () { els.hint.hidden = true }, 5000)
  }

  function hideFrame() {
    state.hasFrame = false
    els.frame.classList.remove('on')
    els.frame.removeAttribute('src')
    els.placeholder.hidden = false
  }

  function drawFrame(msg) {
    if (!msg || !msg.img) return
    if (msg.w) state.frameW = msg.w
    if (msg.h) state.frameH = msg.h
    els.frame.width = state.frameW
    els.frame.height = state.frameH
    els.frame.src = 'data:image/jpeg;base64,' + msg.img
    state.lastFrameAt = Date.now()
    showFrame()
  }

  var live = null

  function connectLive() {
    if (live) return
    if (typeof EventSource !== 'function') { startFallback(); return }
    try {
      live = new EventSource(apiPath('/api/live'))
    } catch (e) {
      live = null
      startFallback()
      return
    }
    live.onmessage = function (event) {
      stopFallback()
      try { drawFrame(JSON.parse(event.data)) } catch (e) { /* 坏帧直接丢 */ }
    }
    /* EventSource 自己会重连；这里只在长时间没有帧时退到轮询兜底。 */
    live.onerror = function () { /* 由 watchdog 决定是否兜底 */ }
  }

  /* SSE 被中间层吃掉（或桌面 webview 不支持）时，退回 1.2s 截图，至少还能看。 */
  function startFallback() {
    if (state.fallbackTimer !== null) return
    state.fallbackTimer = setInterval(function () {
      if (!state.running) return
      fetch(apiPath('/api/screenshot')).then(function (r) {
        if (!r.ok) throw new Error('shot ' + r.status)
        return r.blob()
      }).then(function (blob) {
        var url = URL.createObjectURL(blob)
        var prev = els.frame.getAttribute('src') || ''
        els.frame.src = url
        if (prev.indexOf('blob:') === 0) URL.revokeObjectURL(prev)
        state.lastFrameAt = Date.now()
        showFrame()
      }).catch(function () { /* 引擎未运行 / 页面关闭 */ })
    }, 1200)
  }

  function stopFallback() {
    if (state.fallbackTimer === null) return
    clearInterval(state.fallbackTimer)
    state.fallbackTimer = null
  }

  /* ---------- 坐标映射与输入回放 ---------- */

  /** object-fit: contain 的内容框 → 页面 CSS 像素坐标。 */
  function toPage(clientX, clientY) {
    var rect = els.frame.getBoundingClientRect()
    if (!rect.width || !rect.height) return { x: 0, y: 0 }
    var scale = Math.min(rect.width / state.frameW, rect.height / state.frameH)
    var dispW = state.frameW * scale
    var dispH = state.frameH * scale
    var ox = rect.left + (rect.width - dispW) / 2
    var oy = rect.top + (rect.height - dispH) / 2
    return {
      x: Math.round((clientX - ox) / scale),
      y: Math.round((clientY - oy) / scale),
    }
  }

  function buttonName(button) {
    if (button === 2) return 'right'
    if (button === 1) return 'middle'
    return 'left'
  }

  var pointerDown = false
  var lastMoveAt = 0
  var queuedMove = null

  function flushMove() {
    if (!queuedMove) return
    var point = queuedMove
    queuedMove = null
    sendInput({ type: 'pointer', kind: 'move', x: point.x, y: point.y })
  }

  els.frame.addEventListener('pointerdown', function (event) {
    if (!state.running) return
    event.preventDefault()
    els.frame.focus()
    els.hint.hidden = true
    if (els.kbd) els.kbd.focus({ preventScroll: true })
    pointerDown = true
    try { els.frame.setPointerCapture(event.pointerId) } catch (e) { /* 老 webview */ }
    var point = toPage(event.clientX, event.clientY)
    sendInput({ type: 'pointer', kind: 'down', x: point.x, y: point.y, button: buttonName(event.button) })
  })

  els.frame.addEventListener('pointermove', function (event) {
    if (!state.running) return
    var point = toPage(event.clientX, event.clientY)
    queuedMove = point
    /* 移动节流到 ~40fps：报文太多会把 loopback 和 CDP 都拖慢。 */
    if (Date.now() - lastMoveAt < 24) return
    lastMoveAt = Date.now()
    flushMove()
  })

  els.frame.addEventListener('pointerup', function (event) {
    if (!state.running) return
    event.preventDefault()
    pointerDown = false
    try { els.frame.releasePointerCapture(event.pointerId) } catch (e) { /* 忽略 */ }
    var point = toPage(event.clientX, event.clientY)
    sendInput({ type: 'pointer', kind: 'up', x: point.x, y: point.y, button: buttonName(event.button) })
  })

  els.frame.addEventListener('pointercancel', function () {
    if (!pointerDown) return
    pointerDown = false
    sendInput({ type: 'pointer', kind: 'up', x: 0, y: 0, button: 'left' })
  })

  els.frame.addEventListener('contextmenu', function (event) { event.preventDefault() })

  els.frame.addEventListener('wheel', function (event) {
    if (!state.running) return
    event.preventDefault()
    var point = toPage(event.clientX, event.clientY)
    sendInput({
      type: 'pointer', kind: 'wheel',
      x: point.x, y: point.y,
      deltaX: Math.round(event.deltaX), deltaY: Math.round(event.deltaY),
    })
  }, { passive: false })

  /* 键盘：隐藏 textarea 负责接收，特殊键走 press，可打印字符走 text（中文走 insertText）。 */
  var SPECIAL_KEYS = {
    Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', Escape: 'Escape',
    ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
    Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert',
  }
  var composing = false

  function resetKbd() { if (els.kbd) els.kbd.value = '' }

  els.kbd.addEventListener('keydown', function (event) {
    if (event.isComposing || composing) return
    if (event.ctrlKey || event.metaKey) {
      var base = event.key.length === 1 ? event.key.toLowerCase() : event.key
      event.preventDefault()
      sendInput({ type: 'key', kind: 'press', key: (event.ctrlKey ? 'Control+' : 'Meta+') + base })
      return
    }
    var special = SPECIAL_KEYS[event.key]
    if (special) {
      event.preventDefault()
      sendInput({ type: 'key', kind: 'press', key: special })
    }
  })

  els.kbd.addEventListener('beforeinput', function (event) {
    if (composing) return
    if (event.inputType === 'insertText' && event.data) {
      event.preventDefault()
      sendInput({ type: 'key', kind: 'text', text: event.data })
      resetKbd()
      return
    }
    if (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph') {
      event.preventDefault()
      sendInput({ type: 'key', kind: 'press', key: 'Enter' })
      resetKbd()
    }
  })

  els.kbd.addEventListener('compositionstart', function () { composing = true })
  els.kbd.addEventListener('compositionend', function (event) {
    composing = false
    if (event.data) sendInput({ type: 'key', kind: 'text', text: event.data })
    resetKbd()
  })

  /* 粘贴：textarea 的 paste 不会走 beforeinput.insertText，单独接一次。 */
  els.kbd.addEventListener('paste', function (event) {
    var data = event.clipboardData || window.clipboardData
    var text = data ? data.getData('text') : ''
    if (!text) return
    event.preventDefault()
    sendInput({ type: 'key', kind: 'text', text: text })
  })

  /* ---------- 状态、标签页、日志 ---------- */

  function fmtUrl(url) {
    if (!url || url === 'about:blank') return '(空白页)'
    return url.replace(/^https?:\/\//, '').slice(0, 40)
  }

  function renderStatus(data) {
    var st = data.status || {}
    var wasRunning = state.running
    state.running = !!st.running
    state.headless = !!st.headless
    if (st.viewport && st.viewport.width) {
      state.frameW = st.viewport.width
      state.frameH = st.viewport.height
    }

    els.engine.textContent = state.running
      ? (st.launching ? '启动中…' : '运行中 · ' + (st.channel || 'chromium'))
      : '未启动'
    els.engine.className = 'badge ' + (state.running ? 'on' : 'off')
    els.mode.hidden = !state.running
    els.mode.textContent = st.headless ? '无头' : '有头'
    els.btnHeadless.textContent = st.headless ? '切到有头' : '切到无头'
    els.btnHeadless.title = st.headless ? '切换成有头（会弹出浏览器窗口）' : '切换成无头（不弹窗，只看侧栏）'

    if (!state.running && wasRunning) hideFrame()
    if (state.running && !state.hasFrame) connectLive()

    var c = st.counters || {}
    els.counters.textContent = c.actions
      ? '动作 ' + c.actions + ' · 输入 ' + (c.inputs || 0) + ' · 失败 ' + c.errors
      : ''

    var tabs = st.tabs || []
    els.tabs.innerHTML = ''
    if (tabs.length > 1) {
      tabs.forEach(function (tab) {
        var el = document.createElement('span')
        el.className = 'tab' + (tab.active ? ' active' : '')
        el.textContent = (tab.id || '?') + ' ' + fmtUrl(tab.url)
        el.title = tab.url
        el.onclick = function () { post(apiPath('/api/tabs'), { action: 'select', tab: tab.id }).then(pollStatus) }
        els.tabs.appendChild(el)
      })
    }

    var active = tabs.filter(function (t) { return t.active })[0]
    if (active && document.activeElement !== els.urlInput && active.url && active.url !== 'about:blank') {
      els.urlInput.value = active.url
    }

    var actions = data.actions || []
    if (actions.length) {
      els.log.innerHTML = ''
      actions.forEach(function (a) {
        var li = document.createElement('li')
        var t = document.createElement('span')
        t.className = 't'
        t.textContent = (a.at || '').slice(11, 19)
        var name = document.createElement('span')
        name.className = a.ok ? 'ok' : 'fail'
        name.textContent = (a.ok ? '✓ ' : '✗ ') + a.tool + (a.detail ? ' · ' + a.detail : '')
        if (!a.ok && a.error) name.title = a.error
        var ms = document.createElement('span')
        ms.className = 'ms'
        ms.textContent = a.ms + 'ms'
        li.appendChild(t); li.appendChild(name); li.appendChild(ms)
        els.log.appendChild(li)
      })
    }
  }

  function pollStatus() {
    if (state.statusBusy) return Promise.resolve()
    state.statusBusy = true
    return fetch(apiPath('/api/status')).then(function (r) { return r.json() }).then(function (data) {
      renderStatus(data)
    }).catch(function () { /* 服务重启间隙 */ }).finally(function () { state.statusBusy = false })
  }

  /* ---------- 工具栏 ---------- */

  function openUrl(url) {
    if (!url) return
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url
    els.btnOpen.disabled = true
    post(apiPath('/api/navigate'), { url: url }).then(function (data) {
      if (data && data.ok !== false) connectLive()
    }).finally(function () {
      els.btnOpen.disabled = false
      pollStatus()
    })
  }

  $('nav').addEventListener('submit', function (event) {
    event.preventDefault()
    openUrl(els.urlInput.value.trim())
  })

  els.btnBack.onclick = function () { historyAction('back') }
  els.btnForward.onclick = function () { historyAction('forward') }
  els.btnReload.onclick = function () { historyAction('reload') }

  /* 后退/前进/刷新在工作台要有按钮，走一条与 browser_history 同引擎的最小接口。 */
  function historyAction(action) {
    fetch(apiPath('/api/history'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: action }),
    }).then(function (r) { return r.json() }).then(function (data) {
      if (data && data.ok === false && data.error) alert('[' + data.error.code + '] ' + data.error.message)
      pollStatus()
    }).catch(function () { /* 忽略 */ })
  }

  els.btnDemo.onclick = function () { openUrl(location.origin + '/demo/form.html') }

  els.btnSnapshot.onclick = function () {
    fetch(apiPath('/api/snapshot')).then(function (r) { return r.json() }).then(function (data) {
      if (data.ok === false) {
        els.snapshot.textContent = (data.error ? data.error.message : '快照失败')
        return
      }
      els.snapshot.textContent =
        '# ' + (data.title || '(无标题)') + '\n' + data.url + '（' + data.elements + ' 个元素' +
        (data.truncated ? '，已截断' : '') + '）\n\n' + data.text
    }).catch(function (e) { els.snapshot.textContent = '快照失败: ' + e.message })
  }

  els.btnClose.onclick = function () {
    if (!confirm('关闭浏览器？登录态会持久化，下次打开网址自动重启。')) return
    post(apiPath('/api/control'), { action: 'close' }).then(function () {
      hideFrame()
      stopFallback()
      pollStatus()
    })
  }

  els.btnHeadless.onclick = function () {
    var next = !state.headless
    if (!next && !confirm('切回有头会弹出浏览器窗口。继续？')) return
    els.btnHeadless.disabled = true
    post(apiPath('/api/control'), { action: 'headless', value: next }).then(function (data) {
      if (data && data.ok) {
        if (data.restarted) hideFrame()
        pollStatus()
      }
    }).finally(function () { els.btnHeadless.disabled = false })
  }

  /* ---------- 启动 ---------- */

  pollStatus()
  setInterval(pollStatus, 2000)
  /* watchdog：SSE 断流超过 3s 且浏览器在跑 → 退回截图轮询。 */
  setInterval(function () {
    if (!state.running) { stopFallback(); return }
    if (state.fallbackTimer !== null) return
    if (Date.now() - state.lastFrameAt > 3000) startFallback()
  }, 2000)

  connectLive()
  // 提示条：画面出现后第一次点击就藏起来
  els.frame.addEventListener('focus', function () { els.hint.hidden = true }, { once: true })
})()
