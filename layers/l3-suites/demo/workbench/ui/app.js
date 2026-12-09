/* 工作台 UI：无构建、无依赖。只做「渲染面」——数据永远来自 HTTP 面，工具与数据面不受可见性影响。 */
;(function () {
  'use strict'

  var statusEl = document.getElementById('status')
  var stateEl = document.getElementById('visibility')
  var textEl = document.getElementById('text')
  var statsEl = document.getElementById('stats-result')
  var paused = false
  var latest = null

  function clear() {
    while (statusEl.firstChild) statusEl.removeChild(statusEl.firstChild)
  }

  function line(label, value) {
    var item = document.createElement('li')
    var key = document.createElement('b')
    key.textContent = label
    item.appendChild(key)
    item.appendChild(document.createTextNode(' ' + value))
    statusEl.appendChild(item)
  }

  function render(snapshot) {
    latest = snapshot
    if (paused) return // 渲染面已挂起：数据先留着，回前台时再画
    clear()
    Object.keys(snapshot).forEach(function (key) { line(key, String(snapshot[key])) })
  }

  function refresh() {
    return fetch('api/status', { cache: 'no-store' })
      .then(function (res) { return res.json() })
      .then(function (body) {
        if (!body.ok) throw new Error(body.error || body.code || '状态接口返回失败')
        render(body)
      })
      .catch(function (error) {
        latest = null
        if (paused) return
        clear()
        line('错误', error && error.message ? error.message : String(error))
      })
  }

  function runStats() {
    statsEl.textContent = '统计中…'
    fetch('api/stats', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: textEl.value }),
    })
      .then(function (res) { return res.json() })
      .then(function (body) {
        if (!body.ok) throw new Error(body.error || body.code || '统计失败')
        statsEl.textContent =
          '字符 ' + body.chars +
          '（不含空白 ' + body.charsNoWhitespace + '）· 词段 ' + body.words +
          ' · 行 ' + body.lines + '（非空 ' + body.nonEmptyLines + '）'
      })
      .catch(function (error) {
        statsEl.textContent = '错误：' + (error && error.message ? error.message : String(error))
      })
  }

  document.getElementById('refresh').addEventListener('click', refresh)
  document.getElementById('stats').addEventListener('click', runStats)
  refresh()

  /* 表面可见性（表面生命周期标准）：宿主经 postMessage 告知本页是前台 / 后台 / 被隐藏 / 已拆卸。
     四个钩子与清单 surfaceLifecycle 的声明一一对应。 */
  if (window.CapyclawVisibility) {
    window.CapyclawVisibility.attach({
      onVisibility: function (state) { stateEl.textContent = '可见性：' + state },
      suspendRender: function () { paused = true },
      resumeRender: function () { paused = false; if (latest) render(latest) },
      rehydrate: refresh, // 隐藏期间数据可能过期：回前台重新取
    })
  } else {
    stateEl.textContent = '可见性：独立进程模式（无宿主）'
  }
})()