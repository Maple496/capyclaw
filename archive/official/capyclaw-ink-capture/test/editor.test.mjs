import assert from "node:assert/strict"
import fs from "node:fs"
import vm from "node:vm"
import { test } from "node:test"

const EDITOR_SOURCE = fs.readFileSync(new URL("../editor/editor.js", import.meta.url), "utf8")

class FakeElement {
  constructor() {
    this.dataset = {}
    this.style = {}
    this.textContent = ""
    this.listeners = new Map()
    this.offsetWidth = 0
    const classes = new Set()
    this.classList = {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
    }
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(fn)
  }

  removeEventListener(type, fn) {
    const list = this.listeners.get(type) || []
    const index = list.indexOf(fn)
    if (index >= 0) list.splice(index, 1)
  }

  fire(type, event = {}) {
    for (const fn of this.listeners.get(type) || []) fn(event)
  }
}

test("页面脚本：认领 → 长轮询 → 合成 PNG → 回传 req 与 dataURL", async () => {
  const elements = new Map(
    ["#status", "#status-text", "#toast", "#frame", "#undo", "#clear"].map((key) => [key, new FakeElement()]),
  )
  const requests = []
  let shotBody = null
  let resolveShot
  const shotSent = new Promise((resolve) => {
    resolveShot = resolve
  })
  let watchCount = 0

  /* 脚本用相对地址（可能挂在宿主前缀下），所以这里也按相对地址匹配 */
  const json = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body })

  const fetchStub = (url, init = {}) => {
    requests.push({ url, init })
    if (url.endsWith("api/ink/status")) return json({ ok: true, shot_req: 0 })
    if (url.endsWith("api/ink/claim")) return json({ ok: true })
    if (url.includes("api/ink/watch")) {
      watchCount++
      if (watchCount === 1) {
        return json({ ok: true, shot_req: 1, connected: true, shot_options: { trim: false, max: 640 } })
      }
      return new Promise(() => {})
    }
    if (url.endsWith("api/ink/shot")) {
      shotBody = JSON.parse(init.body || "{}")
      resolveShot()
      return json({ ok: true })
    }
    return json({})
  }

  let undoCount = 0
  let clearCount = 0
  let shotOptionsSeen = null
  const board = {
    mounted: true,
    status: () => ({ width: 1600, height: 900, strokes: 2 }),
    screenshot: (options) => {
      shotOptionsSeen = options
      return "data:image/png;base64,AAAA"
    },
    undo: () => {
      undoCount++
      return true
    },
    clear: () => {
      clearCount++
    },
  }

  const windowListeners = new Map()
  const documentListeners = new Map()
  const document = {
    readyState: "complete",
    visibilityState: "visible",
    querySelector: (selector) => elements.get(selector) || null,
    addEventListener: (type, fn) => {
      if (!documentListeners.has(type)) documentListeners.set(type, [])
      documentListeners.get(type).push(fn)
    },
  }

  const window = {
    InkBoard: board,
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 1,
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, [])
      windowListeners.get(type).push(fn)
    },
    removeEventListener() {},
  }

  const context = {
    window,
    document,
    console,
    fetch: fetchStub,
    navigator: { sendBeacon: () => true },
    Blob: class Blob {
      constructor(parts) {
        this.parts = parts
      }
    },
    setTimeout: (fn, ms, ...args) => {
      /* 心跳的 3s sleep 不落地，测试进程不被常驻定时器拖住 */
      if (ms >= 1000) return 0
      const timer = setTimeout(fn, ms, ...args)
      timer.unref?.()
      return timer
    },
    clearTimeout,
    Math,
    JSON,
  }
  window.window = window
  vm.createContext(context)
  vm.runInContext(EDITOR_SOURCE, context, { filename: "editor.js" })

  await shotSent

  assert.equal(shotBody && shotBody.req, 1, "回传的 req 应与服务端 shot_req 一致")
  assert.equal(shotBody.data, "data:image/png;base64,AAAA")
  assert.equal(shotBody.meta.strokes, 2, "回传时应带上当前笔画数")
  assert.equal(shotOptionsSeen && shotOptionsSeen.trim, false, "应把 shot_options.trim 传给画板")
  assert.equal(shotOptionsSeen && shotOptionsSeen.max, 640, "应把 shot_options.max 传给画板")
  /* 页面可能挂在宿主前缀下，所以脚本用相对地址请求（不以 / 开头） */
  assert.ok(
    requests.some((request) => request.url === "api/ink/claim" && String(request.init.body).includes('"force":true')),
    "应带 force 认领页面",
  )
  assert.ok(requests.some((request) => request.url.startsWith("api/ink/watch?shot=")))

  const status = elements.get("#status")
  const statusText = elements.get("#status-text")
  assert.equal(status.dataset.connected, "1")
  assert.equal(statusText.textContent, "等 DSH 取图")

  elements.get("#undo").fire("click")
  assert.equal(undoCount, 1)

  elements.get("#clear").fire("click")
  assert.equal(clearCount, 1)
  assert.equal(elements.get("#toast").textContent, "已清空")

  /* 页面卸载：停掉心跳与长轮询，发送 release beacon */
  for (const fn of documentListeners.get("visibilitychange") || []) {
    /* 保持 visible，不应触发重连副作用 */
    fn({})
  }
  for (const fn of windowListeners.get("pagehide") || []) fn({})
})
