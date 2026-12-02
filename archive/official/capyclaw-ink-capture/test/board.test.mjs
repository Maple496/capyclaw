import assert from "node:assert/strict"
import fs from "node:fs"
import vm from "node:vm"
import { test } from "node:test"

const BOARD_SOURCE = fs.readFileSync(new URL("../editor/board.js", import.meta.url), "utf8")

/* ---------- 最小 DOM / Canvas 桩：只验证画板状态机与导出，不做像素渲染 ---------- */

function makeContext2D() {
  const ops = []
  const ctx = { ops }
  for (const name of [
    "setTransform",
    "clearRect",
    "fillRect",
    "beginPath",
    "arc",
    "fill",
    "moveTo",
    "lineTo",
    "quadraticCurveTo",
    "stroke",
    "save",
    "restore",
    "drawImage",
  ]) {
    ctx[name] = (...args) => {
      ops.push([name, ...args])
    }
  }
  return ctx
}

class FakeNode {
  constructor(tag = "div") {
    this.tagName = tag.toUpperCase()
    this.style = {}
    this.dataset = {}
    this.children = []
    this.listeners = new Map()
    this.clientWidth = 0
    this.clientHeight = 0
    this.width = 0
    this.height = 0
    this._innerHTML = ""
    this.ctx2d = makeContext2D()
    this.captured = null
  }

  set innerHTML(value) {
    this._innerHTML = value
    this.children = []
  }

  get innerHTML() {
    return this._innerHTML
  }

  appendChild(child) {
    this.children.push(child)
    return child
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

  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }
  }

  setPointerCapture() {
    this.captured = true
  }

  releasePointerCapture() {
    this.captured = null
  }

  setAttribute(name, value) {
    this[name] = String(value)
  }

  getAttribute(name) {
    return this[name] ?? null
  }

  getContext() {
    return this.ctx2d
  }

  toDataURL() {
    return "data:image/png;base64,AAAA"
  }
}

function buildWindow({ work = null } = {}) {
  const host = new FakeNode("div")
  host.clientWidth = 800
  host.clientHeight = 600

  const store = new Map()
  const registered = []
  const created = []
  const windowListeners = new Map()

  const document = {
    readyState: "complete",
    createElement: (tag) => {
      const node = new FakeNode(tag)
      if (String(tag).toLowerCase() === "canvas") created.push(node)
      return node
    },
    getElementById: (id) => (id === "stage" ? host : null),
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  }

  const context = {
    console,
    document,
    getComputedStyle: () => ({ position: "relative" }),
    requestAnimationFrame: (fn) => {
      fn()
      return 1
    },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    performance: { now: () => Date.now() },
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
  }
  context.window = context
  context.devicePixelRatio = 2
  context.innerWidth = 800
  context.innerHeight = 600
  context.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, [])
    windowListeners.get(type).push(fn)
  }
  context.removeEventListener = (type, fn) => {
    const list = windowListeners.get(type) || []
    const index = list.indexOf(fn)
    if (index >= 0) list.splice(index, 1)
  }
  if (work) {
    context.Work = {
      register(definition) {
        registered.push(definition)
      },
    }
  }

  vm.createContext(context)
  vm.runInContext(BOARD_SOURCE, context, { filename: "board.js" })
  return { context, host, store, registered, windowListeners, created }
}

let clock = 0
function pointer(type, x, y, overrides = {}) {
  clock += 16
  return {
    type,
    button: 0,
    pointerId: 1,
    pointerType: "pen",
    pressure: 0.65,
    clientX: x,
    clientY: y,
    timeStamp: clock,
    preventDefault() {},
    getCoalescedEvents() {
      return []
    },
    ...overrides,
  }
}

function drawStroke(canvas, points) {
  const fire = (type, event) => {
    for (const fn of canvas.listeners.get(type) || []) fn(event)
  }
  fire("pointerdown", pointer("pointerdown", points[0][0], points[0][1]))
  for (const [x, y] of points.slice(1)) fire("pointermove", pointer("pointermove", x, y))
  fire("pointerup", pointer("pointerup", points[points.length - 1][0], points[points.length - 1][1]))
}

test("独立页面：挂载、画笔状态、截图、撤销与持久化", () => {
  const { context, host, store, created } = buildWindow()
  const board = context.window.InkBoard
  assert.equal(board.mounted, true)
  assert.equal(host.children.length, 1)

  const canvas = host.children[0]
  canvas.clientWidth = 800
  canvas.clientHeight = 600
  const status0 = board.status()
  assert.equal(status0.width, 1600)
  assert.equal(status0.height, 1200)
  assert.equal(status0.strokes, 0)

  drawStroke(canvas, [
    [100, 100],
    [120, 112],
    [150, 140],
    [190, 160],
    [230, 150],
  ])

  const status1 = board.status()
  assert.equal(status1.strokes, 1)
  assert.ok(canvas.ctx2d.ops.some((op) => op[0] === "quadraticCurveTo"), "应该走出平滑曲线")
  assert.ok(canvas.ctx2d.ops.some((op) => op[0] === "stroke"), "应该实际落笔")
  /* 页面画布保持透明：纸张与点阵在背景层，不能画进画布。 */
  assert.ok(!canvas.ctx2d.ops.some((op) => op[0] === "fillRect"), "画布不应有纸张/网格填充")

  /* 墨迹必须画在 dpr 变换之后的 CSS 坐标系里，否则会缩到左上角。 */
  const transforms = canvas.ctx2d.ops.filter((op) => op[0] === "setTransform")
  assert.ok(transforms.length >= 1)
  assert.deepEqual(transforms[transforms.length - 1].slice(1), [2, 0, 0, 2, 0, 0])
  const strokeIndex = canvas.ctx2d.ops.findIndex((op) => op[0] === "stroke")
  const transformIndex = canvas.ctx2d.ops.findLastIndex((op) => op[0] === "setTransform")
  assert.ok(transformIndex < strokeIndex, "画墨前必须已经设置 dpr 变换")

  created.length = 0
  assert.equal(board.screenshot(), "data:image/png;base64,AAAA")
  const exported = created[created.length - 1]
  assert.ok(exported.width > 100 && exported.width < 1600, "默认应裁掉大片空白")
  assert.equal(exported.ctx2d.fillStyle, "#ffffff", "导出必须是纯白底")
  const draw = exported.ctx2d.ops.find((op) => op[0] === "drawImage")
  assert.ok(draw, "导出应把裁剪区域画到输出画布")
  assert.ok(draw[2] > 0 && draw[3] > 0, "裁剪起点应在画布内部")
  assert.equal(draw[4], exported.width, "未触发缩放时源宽等于输出宽")
  assert.equal(draw[5], exported.height)

  const saved = JSON.parse(store.get("ink-capture.board.v1"))
  assert.equal(saved.strokes.length, 1)
  assert.ok(saved.strokes[0].points.length >= 3)

  assert.equal(board.undo(), true)
  assert.equal(board.status().strokes, 0)
  assert.equal(board.undo(), false)
  assert.equal(JSON.parse(store.get("ink-capture.board.v1")).strokes.length, 0)

  drawStroke(canvas, [
    [300, 300],
    [340, 330],
    [380, 320],
  ])
  assert.equal(board.status().strokes, 1)
  board.clear()
  assert.equal(board.status().strokes, 0)
})

test("导出：full 取整页，max 限制长边，inkBounds 覆盖笔迹", () => {
  const { context, host, created } = buildWindow()
  const board = context.window.InkBoard
  const canvas = host.children[0]
  canvas.clientWidth = 800
  canvas.clientHeight = 600

  drawStroke(canvas, [
    [260, 220],
    [320, 250],
    [390, 280],
  ])

  const bounds = board.inkBounds()
  assert.ok(bounds)
  assert.ok(bounds.x0 < 260 && bounds.x1 > 390, "包围盒要包含笔宽")
  assert.ok(bounds.y0 < 220 && bounds.y1 > 280)

  created.length = 0
  board.screenshot({ trim: false, max: 4096 })
  const full = created[created.length - 1]
  assert.equal(full.width, 1600)
  assert.equal(full.height, 1200)

  created.length = 0
  board.screenshot({ trim: false, max: 160 })
  const small = created[created.length - 1]
  assert.equal(Math.max(small.width, small.height), 160)
  assert.equal(small.width, 160)
  assert.equal(small.height, 120)

  created.length = 0
  board.screenshot({ trim: true, max: 160 })
  const cropped = created[created.length - 1]
  assert.ok(cropped.width <= 160 && cropped.height <= 160)
  assert.ok(Math.max(cropped.width, cropped.height) === 160, "裁剪后长边也应受 max 限制")
})

test("单点轻触也会留下一个可撤销的墨点", () => {
  const { context, host } = buildWindow()
  const board = context.window.InkBoard
  const canvas = host.children[0]
  canvas.clientWidth = 800
  canvas.clientHeight = 600

  drawStroke(canvas, [[200, 200]])
  assert.equal(board.status().strokes, 1)
  assert.ok(canvas.ctx2d.ops.some((op) => op[0] === "arc"))
  board.undo()
  assert.equal(board.status().strokes, 0)
})

test("Work 容器：注册 mount / destroy，mount 后同样的画板可用", () => {
  const { context, host, registered } = buildWindow({ work: {} })
  assert.equal(registered.length, 1)
  assert.equal(typeof registered[0].mount, "function")
  assert.equal(typeof registered[0].destroy, "function")
  assert.equal(context.window.InkBoard.mounted, false)

  let ready = false
  registered[0].mount({
    stage: host,
    viewDoc: JSON.stringify({ paper: "#ffffff", ink: "#112233" }),
    ready: () => {
      ready = true
    },
  })
  assert.equal(ready, true)
  assert.equal(context.window.InkBoard.mounted, true)
  assert.equal(context.window.InkBoard.status().width, 1600)

  registered[0].destroy()
  assert.equal(context.window.InkBoard.mounted, false)
})
