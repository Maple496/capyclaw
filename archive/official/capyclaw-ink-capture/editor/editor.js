/**
 * 墨板页面 ↔ 本机取图桥。
 *
 * 页面只做两件事：
 *   1. 每 3s 声明自己是当前在线的墨板（/api/ink/claim）；
 *   2. 长轮询取图请求（/api/ink/watch），收到后把画布合成 PNG 回传（/api/ink/shot）。
 *
 * 不接收任何改画指令 —— DSH 只读，不写这块端口的内容。
 */
"use strict";

(() => {
  const $ = (selector) => document.querySelector(selector)
  const statusEl = $("#status")
  const statusText = $("#status-text")
  const toastEl = $("#toast")
  const frameEl = $("#frame")

  if (!window.InkBoard) {
    if (statusText) statusText.textContent = "画板未加载"
    return
  }

  const board = window.InkBoard
  const clientId = "ink-" + Math.random().toString(36).slice(2, 10)
  const state = {
    active: false,
    lastShot: 0,
    stopped: false,
    toastTimer: 0,
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  function setStatus(connected) {
    if (!statusEl) return
    statusEl.dataset.connected = connected ? "1" : "0"
    if (statusText) statusText.textContent = connected ? "等 DSH 取图" : "未连接"
  }

  function toast(text, kind = "") {
    if (!toastEl) return
    toastEl.textContent = text
    toastEl.dataset.kind = kind
    toastEl.classList.add("show")
    clearTimeout(state.toastTimer)
    state.toastTimer = setTimeout(() => toastEl.classList.remove("show"), 1600)
  }

  function flash() {
    if (!frameEl) return
    frameEl.classList.remove("capturing")
    /* 强制重排，保证连续取图时动画能重播 */
    void frameEl.offsetWidth
    frameEl.classList.add("capturing")
    setTimeout(() => frameEl.classList.remove("capturing"), 700)
  }

  /* 页面可能挂在宿主网页端口的某个前缀下（例如 /plugins/ink-capture-board/），
   * 所以一律用相对地址请求；独立运行时相对地址同样落在根上。 */
  const API_BASE = "api/ink"

  async function api(path, init = {}) {
    const response = await fetch(API_BASE + path, {
      cache: "no-store",
      headers: { "content-type": "application/json" },
      ...init,
    })
    if (!response.ok) throw new Error("HTTP " + response.status)
    return response.json()
  }

  function meta() {
    const size = board.status()
    return { width: size.width, height: size.height, strokes: size.strokes }
  }

  async function claim(force = true) {
    try {
      const result = await api("/claim", {
        method: "POST",
        body: JSON.stringify({ id: clientId, force, meta: meta() }),
      })
      return !!(result && result.ok)
    } catch {
      return false
    }
  }

  async function heartbeat() {
    for (;;) {
      if (state.stopped) return
      const ok = await claim(true)
      if (ok !== state.active) {
        state.active = ok
        setStatus(ok)
        if (ok) watch()
      }
      await sleep(3000)
    }
  }

  function shotOptions(value) {
    const trim = !(value && value.trim === false)
    const max = Number(value && value.max)
    return { trim, max: Number.isFinite(max) && max >= 160 ? Math.min(max, 4096) : 1280 }
  }

  async function watch() {
    if (state.watching) return
    state.watching = true
    try {
      while (!state.stopped && state.active) {
        try {
          const result = await api(
            "/watch?shot=" + state.lastShot + "&timeout=" + (state.active ? 20 : 5),
          )
          const req = Number(result && result.shot_req) || 0
          if (req > state.lastShot) {
            state.lastShot = req
            await capture(req, shotOptions(result && result.shot_options))
          }
        } catch {
          await sleep(900)
        }
      }
    } finally {
      state.watching = false
    }
  }

  async function capture(req, options) {
    flash()
    toast("正在取图…")
    let data = ""
    try {
      data = board.screenshot(options)
    } catch (error) {
      console.error("[ink-capture] 画面合成失败", error)
    }
    try {
      await api("/shot", {
        method: "POST",
        body: JSON.stringify({ req, data, meta: meta() }),
      })
      toast(data ? "已交给 DSH" : "取图失败", data ? "" : "error")
    } catch (error) {
      console.error("[ink-capture] 回传失败", error)
      toast("回传失败", "error")
    }
  }

  async function release() {
    state.stopped = true
    try {
      const body = new Blob([JSON.stringify({ id: clientId })], { type: "application/json" })
      navigator.sendBeacon(API_BASE + "/release", body)
    } catch {
      /* 页面卸载路径不抛 */
    }
  }

  function wireUi() {
    $("#undo")?.addEventListener("click", () => {
      if (!board.undo()) toast("没有可撤销的笔迹")
    })
    $("#clear")?.addEventListener("click", () => {
      if (!board.status().strokes) return
      board.clear()
      toast("已清空")
    })
  }

  async function boot() {
    /* 先问一次服务端：避免重载页面把历史取图请求当成新请求再画一遍。 */
    try {
      const status = await api("/status")
      state.lastShot = Number(status && status.shot_req) || 0
    } catch {
      /* 服务端尚未就绪：下面心跳会重试 */
    }
    setStatus(false)
    wireUi()
    window.addEventListener("pagehide", release)
    window.addEventListener("beforeunload", release)
    if (document.visibilityState === "visible") {
      const ok = await claim(true)
      state.active = ok
      setStatus(ok)
      if (ok) watch()
    }
    heartbeat()
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !state.active) {
      claim(true).then((ok) => {
        state.active = ok
        setStatus(ok)
        if (ok) watch()
      })
    }
  })

  boot()
})()
