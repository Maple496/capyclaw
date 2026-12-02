/**
 * 浏览器工作台前端（无框架无构建）——真实浏览器外观：标签栏 + 地址栏 + 整幅画面。
 *
 * 两条数据通道：
 *   1. /api/live（SSE）推当前活动页的 JPEG 帧 —— 画面是「真」的，不是 1.2s 轮询截图；
 *   2. /api/input（POST）把画面里的鼠标/滚轮/键盘回放成页面里的真实输入。
 * 其余（状态、标签页、导航、历史）都走 /api/*，与 AI 的 browser_* 工具共用同一引擎实例。
 *
 * 窄栏（DSH 右侧边栏）与宽窗口共用同一份布局：@media 只在细节上收边。
 */
(function () {
  'use strict'

  var $ = function (id) { return document.getElementById(id) }
  var els = {
    tabs: $('tabs'), newTab: $('btn-newtab'),
    stage: $('stage'), frame: $('frame'), placeholder: $('placeholder'), hint: $('hint'),
    wall: $('wall'), wallText: $('wall-text'),
    urlInput: $('url-input'), kbd: $('kbd'),
    btnBack: $('btn-back'), btnForward: $('btn-forward'), btnReload: $('btn-reload'),
  }

  var state = {
    running: false,
    frameW: 1280,
    frameH: 800,
    lastFrameAt: 0,
    hasFrame: false,
    fallbackTimer: null,
    hintTimer: null,
    statusBusy: false,
    tabsSig: null,
  }

  /* ---------- 基础请求 ---------- */

  /* 端点跟着页面走：embedded 在 /capyclaw/browser/，standalone 在 /，
   * 同一份 UI 不用知道基建把服务放在哪。 */
  var API_ROOT = new URL('.', document.baseURI).pathname
  function apiPath(path) { return API_ROOT + String(path).replace(/^\//, '') }

  /* 内联提示条：替代 alert()。alert 是同步模态，会冻住整个工作台 JS（轮询/SSE 全停），
     一次失败就把界面卡死；toast 非阻塞，6s 自动消失，轮询照常。 */
  var toastTimer = null
  function toast(msg) {
    var el = document.getElementById('toast')
    if (!el) return
    el.textContent = msg
    el.hidden = false
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(function () { el.hidden = true }, 6000)
  }

  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (r) { return r.json() }).then(function (data) {
      if (data && data.ok === false && data.error) {
        toast('[' + (data.error.code || 'ERROR') + '] ' + data.error.message +
          (data.error.hint ? ' ' + data.error.hint : ''))
      }
      return data
    }).catch(function (e) { toast('请求失败: ' + e.message) })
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
    /* 提示只在第一帧后露 5 秒，之后让位给画面本身。句柄存起来，hideFrame 时取消，
       避免画面已隐藏后旧定时器又把 hint 状态改回去（竞态）。 */
    if (state.hintTimer) clearTimeout(state.hintTimer)
    state.hintTimer = setTimeout(function () { els.hint.hidden = true; state.hintTimer = null }, 5000)
  }

  function hideFrame() {
    state.hasFrame = false
    if (state.hintTimer) { clearTimeout(state.hintTimer); state.hintTimer = null }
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
    /* 渲染面挂起时不建帧订阅：SSE 关闭使 watching=frameSubs.size 归零，
     * 引擎可空闲回收（标准 §5 的期望行为）。恢复前台由 startRenderLoops 重开。 */
    if (renderSuspended) return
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
    if (renderSuspended) return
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

  /* ---------- 表面可见性（渲染面生命周期，标准 §2/§5） ---------- */
  /* 本 UI 无构建、原样拷贝部署（build-plugin.mjs 的 copyDirs），不能 import 共享包，
   * 故内联一个最小 visibility 订阅器（纯订阅，无桥）。协议常量真源：
   * layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs —— 改那边必须同步这里。
   * iframe 内 document.hidden 只反映顶层 tab，被宿主藏起来不触发 visibilitychange，
   * 表面可见性只能由宿主 postMessage 告知；hidden 必须挂起渲染面。 */
  var VISIBILITY_MESSAGE = 'capyclaw:workbench:visibility'
  var VISIBILITY_ACK_MESSAGE = 'capyclaw:workbench:visibility-ack'
  var VISIBILITY_STATES = ['foreground', 'background', 'hidden', 'detached']

  var renderSuspended = false
  var statusTimer = null
  var watchdogTimer = null

  /* watchdog：SSE 断流超过 3s 且浏览器在跑 → 退回截图轮询。 */
  function watchdogTick() {
    if (!state.running) { stopFallback(); return }
    if (state.fallbackTimer !== null) return
    if (Date.now() - state.lastFrameAt > 3000) startFallback()
  }

  /* 渲染面循环的唯一起停点：句柄 null-guard，快速切换不会叠出重复定时器。
   * 起 = 状态轮询 + SSE 看门狗 + 帧订阅（SSE，无 SSE 时兜底截屏）。 */
  function startRenderLoops() {
    if (statusTimer === null) statusTimer = setInterval(pollStatus, 2000)
    if (watchdogTimer === null) watchdogTimer = setInterval(watchdogTick, 2000)
    connectLive()
  }

  /* 停 = 状态轮询 + SSE 看门狗 + 兜底截屏 + 帧订阅全清。SSE 关闭使
   * watching=frameSubs.size 归零 → 引擎可空闲回收（期望行为，标准 §5）。 */
  function stopRenderLoops() {
    if (statusTimer !== null) { clearInterval(statusTimer); statusTimer = null }
    if (watchdogTimer !== null) { clearInterval(watchdogTimer); watchdogTimer = null }
    stopFallback()
    if (live) { try { live.close() } catch (e) { /* ignore */ } live = null }
  }

  /* 幂等：同态重复消息不重启/重停。hidden/detached 挂起渲染面；
   * foreground/background 恢复（background 只是失焦、仍可见，渲染面保持运转）。 */
  function setRenderVisibility(next) {
    var suspend = next === 'hidden' || next === 'detached'
    if (suspend === renderSuspended) return
    renderSuspended = suspend
    if (suspend) { stopRenderLoops(); return }
    startRenderLoops()
    /* 回前台立即补一次状态：隐藏期间引擎可能已被空闲回收，
     * 靠这次 pollStatus 的 restorable→resume 把上次的页面找回来。 */
    pollStatus()
  }

  function onVisibilityMessage(event) {
    /* 只认同源宿主（浮标/portal 与本页同 origin）；跨源消息一律丢弃。 */
    if (event.origin !== location.origin) return
    var data = event.data
    if (!data || data.type !== VISIBILITY_MESSAGE) return
    if (VISIBILITY_STATES.indexOf(data.state) === -1) return
    setRenderVisibility(data.state)
    try {
      if (event.source) {
        event.source.postMessage({ type: VISIBILITY_ACK_MESSAGE, state: data.state, sid: data.sid }, event.origin)
      }
    } catch (e) { /* 宿主已关闭等场景忽略 */ }
  }
  window.addEventListener('message', onVisibilityMessage)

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

  /* ---------- 状态与标签页 ---------- */

  function tabLabel(tab) {
    if (tab.title) return tab.title.slice(0, 30)
    var url = tab.url
    if (!url || url === 'about:blank') return '新标签页'
    return url.replace(/^https?:\/\//, '').slice(0, 30)
  }

  /* 标签栏像真实浏览器：始终可见，单击切换、× 关闭、+ 新建。
   * 引擎还没标签时放一个「新标签页」占位标签，点它聚焦地址栏。
   * 签名不变就不重建 DOM：否则 2s 轮询会在用户点击途中换掉节点，丢掉 click。 */
  function renderTabs(tabs) {
    var sig = tabs.map(function (t) { return t.id + '|' + (t.url || '') + '|' + (t.title || '') + '|' + (t.active ? 1 : 0) }).join(',')
    if (sig === state.tabsSig) return
    state.tabsSig = sig
    els.tabs.innerHTML = ''
    if (!tabs.length) {
      var ghost = document.createElement('span')
      ghost.className = 'tab active'
      ghost.title = '在地址栏输入网址，回车打开'
      var gl = document.createElement('span')
      gl.className = 'tab-label'
      gl.textContent = '新标签页'
      ghost.appendChild(gl)
      ghost.onclick = function () { els.urlInput.focus(); els.urlInput.select() }
      els.tabs.appendChild(ghost)
      return
    }
    tabs.forEach(function (tab) {
      var el = document.createElement('span')
      el.className = 'tab' + (tab.active ? ' active' : '')
      el.title = (tab.title ? tab.title + '\n' : '') + (tab.url || 'about:blank')
      var label = document.createElement('span')
      label.className = 'tab-label'
      label.textContent = tabLabel(tab)
      el.appendChild(label)
      var close = document.createElement('button')
      close.type = 'button'
      close.className = 'tab-close'
      close.title = '关闭标签页'
      close.textContent = '×'
      close.onclick = function (event) {
        event.stopPropagation()
        post(apiPath('/api/tabs'), { action: 'close', tab: tab.id }).then(pollStatus)
      }
      el.appendChild(close)
      el.onclick = function () { post(apiPath('/api/tabs'), { action: 'select', tab: tab.id }).then(pollStatus) }
      els.tabs.appendChild(el)
    })
  }

  function renderStatus(data) {
    var st = data.status || {}
    var wasRunning = state.running
    state.running = !!st.running
    state.restorable = !!st.restorable
    if (st.viewport && st.viewport.width) {
      state.frameW = st.viewport.width
      state.frameH = st.viewport.height
    }

    /* 活动页停在 DSH Web 自身 401 鉴权页：盖解释层，藏掉「点画面」提示。 */
    var wall = st.authWall || ''
    els.wall.hidden = !wall
    if (wall) { els.wallText.textContent = wall; els.hint.hidden = true }

    if (!state.running && wasRunning) hideFrame()
    if (state.running && !state.hasFrame) connectLive()

    renderTabs(st.tabs || [])

    var active = (st.tabs || []).filter(function (t) { return t.active })[0]
    if (active && document.activeElement !== els.urlInput && active.url && active.url !== 'about:blank') {
      els.urlInput.value = active.url
    }
  }

  function pollStatus() {
    if (state.statusBusy) return Promise.resolve()
    state.statusBusy = true
    return fetch(apiPath('/api/status')).then(function (r) { return r.json() }).then(function (data) {
      renderStatus(data)
    }).catch(function () { /* 服务重启间隙 */ }).finally(function () { state.statusBusy = false })
  }

  /* ---------- 地址栏与历史 ---------- */

  function openUrl(url) {
    if (!url) return
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url
    post(apiPath('/api/navigate'), { url: url }).then(function (data) {
      if (data && data.ok !== false) connectLive()
    }).finally(function () {
      pollStatus()
    })
  }

  $('nav').addEventListener('submit', function (event) {
    event.preventDefault()
    openUrl(els.urlInput.value.trim())
    els.urlInput.blur()
  })

  els.btnBack.onclick = function () { historyAction('back') }
  els.btnForward.onclick = function () { historyAction('forward') }
  els.btnReload.onclick = function () { historyAction('reload') }

  /* 后退/前进/刷新走一条与 browser_history 同引擎的最小接口。 */
  function historyAction(action) {
    fetch(apiPath('/api/history'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: action }),
    }).then(function (r) { return r.json() }).then(function (data) {
      if (data && data.ok === false && data.error) toast('[' + data.error.code + '] ' + data.error.message)
      pollStatus()
    }).catch(function () { /* 忽略 */ })
  }

  /* 新建标签页：与 browser_tabs(action=new) 同源；开完聚焦地址栏，像真实浏览器。 */
  els.newTab.onclick = function () {
    post(apiPath('/api/tabs'), { action: 'new' }).then(function (data) {
      if (data && data.ok !== false) {
        connectLive()
        els.urlInput.value = ''
        els.urlInput.focus()
      }
      pollStatus()
    })
  }

  /* ---------- 启动 ---------- */

  /* 先读一次状态：若浏览器已被空闲回收/停服挂起，但留有上次的标签页，
     就自动恢复一次（resume = 懒启动 + 标签恢复，不附带新导航），
     于是「重开这个会话还能看到上次的页面」。只在打开工作台时触发一次；
     面板开着时实时帧订阅（watching>0）会保护浏览器不被空闲回收。 */
  pollStatus().then(function () {
    if (!state.running && state.restorable) {
      post(apiPath('/api/control'), { action: 'resume' })
        .then(function () { pollStatus() })
        .catch(function () { /* 恢复失败不阻塞工作台 */ })
    }
  })
  /* 渲染面循环统一由 startRenderLoops 起（状态轮询 2s + SSE 看门狗 2s + 帧订阅），
   * 宿主 visibility 消息 hidden 时经 stopRenderLoops 全停、foreground 时重建。 */
  startRenderLoops()

  /* 真实卸载：清渲染面循环并摘订阅监听（新增定时器/监听皆可清理）；
   * bfcache 冻结（persisted）保持原样——定时器被冻结而非销毁，恢复时自会续跑。 */
  window.addEventListener('pagehide', function (event) {
    if (event && event.persisted) return
    stopRenderLoops()
    window.removeEventListener('message', onVisibilityMessage)
  })

  // 提示条：画面出现后第一次点击就藏起来
  els.frame.addEventListener('focus', function () { els.hint.hidden = true }, { once: true })
})()
