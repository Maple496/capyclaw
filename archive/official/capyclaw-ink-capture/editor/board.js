/**
 * 墨板 —— 单文件笔迹画板（Work 容器 / 独立端口两用）。
 *
 * 这是 editor/index.html 的画面本体，也可以直接作为 ddr0 的 view-decorator
 * 作品上传：检测到 window.Work 时走 Work.register({ mount, destroy })，
 * 否则自动挂到 #stage / #app / body，作为独立页面运行。
 *
 * 对外只读接口（editor.js 用）：
 *   window.InkBoard.screenshot({ trim, max }) -> PNG dataURL（默认裁到笔迹范围）
 *   window.InkBoard.status()     -> { width, height, strokes, revision }
 *   window.InkBoard.clear() / undo() / mount(el) / unmount()
 */
"use strict";

(() => {
  const PAPER = "#f8f6f1"
  const INK = "#1c1c22"
  /* 点阵只画在页面背景上，画布保持透明；导出时不会带上这些噪点。 */
  const GRID_IMAGE = "radial-gradient(circle, rgba(31, 41, 55, 0.075) 1px, transparent 1.2px)"
  const GRID_SIZE = "28px 28px"
  const EXPORT_PAPER = "#ffffff"
  const BASE_WIDTH = 3.1
  const MIN_STEP = 0.9
  const STORE_KEY = "ink-capture.board.v1"

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })

  function readConfig(viewDoc) {
    const fallback = { ink: INK, paper: PAPER }
    if (typeof viewDoc !== "string" || !viewDoc.trim()) return fallback
    try {
      const value = JSON.parse(viewDoc)
      if (!value || typeof value !== "object") return fallback
      const paper = typeof value.paper === "string" && /^#|rgb|hsl/i.test(value.paper) ? value.paper : PAPER
      const ink = typeof value.ink === "string" && /^#|rgb|hsl/i.test(value.ink) ? value.ink : INK
      return { ink, paper }
    } catch {
      return fallback
    }
  }

  class InkBoard {
    constructor(host, config = {}) {
      this.host = host
      this.config = { ink: INK, paper: PAPER, ...config }
      this.canvas = document.createElement("canvas")
      this.ctx = null
      this.strokes = []
      this.live = null
      this.w = 0
      this.h = 0
      this.dpr = 1
      this.revision = 0
      this.rect = null
      this.ro = null
      this.listeners = new Set()
      this.lastPenAt = 0
      this.frame = 0
      this.lastStoreAt = 0
      this.rectTimer = 0
      this.onDown = this.onDown.bind(this)
      this.onMove = this.onMove.bind(this)
      this.onUp = this.onUp.bind(this)
      this.onResize = this.onResize.bind(this)
      this.onKey = this.onKey.bind(this)
      this.onCleanup = this.onCleanup.bind(this)

      this.host.innerHTML = ""
      if (getComputedStyle(this.host).position === "static") this.host.style.position = "relative"
      this.host.dataset.mark = "ink-capture-board"
      /* 纸张与点阵放在背景层；画布透明，墨迹下面没有网格像素。 */
      this.host.style.backgroundColor = this.config.paper
      this.host.style.backgroundImage = GRID_IMAGE
      this.host.style.backgroundSize = GRID_SIZE
      this.canvas.className = "ink-canvas"
      this.canvas.setAttribute("aria-label", "墨板画布")
      this.canvas.style.cssText =
        "display:block;width:100%;height:100%;touch-action:none;cursor:crosshair;background:transparent;"
      this.host.appendChild(this.canvas)

      this.ctx = this.canvas.getContext("2d")
      this.bind()
      this.restore()
      this.resize()
      this.ro = typeof ResizeObserver === "function" ? new ResizeObserver(this.onResize) : null
      this.ro?.observe(this.host)
      window.addEventListener("resize", this.onResize)
      window.addEventListener("keydown", this.onKey)
      window.addEventListener("beforeunload", this.onCleanup)
    }

    /* ---------------- lifecycle ---------------- */

    bind() {
      this.canvas.addEventListener("pointerdown", this.onDown)
      this.canvas.addEventListener("pointermove", this.onMove)
      this.canvas.addEventListener("pointerup", this.onUp)
      this.canvas.addEventListener("pointercancel", this.onUp)
      this.canvas.addEventListener("pointerleave", this.onUp)
      this.canvas.addEventListener("contextmenu", (event) => event.preventDefault())
    }

    destroy() {
      this.ro?.disconnect()
      this.ro = null
      this.persist(true)
      cancelAnimationFrame(this.frame)
      clearTimeout(this.rectTimer)
      this.canvas.removeEventListener("pointerdown", this.onDown)
      this.canvas.removeEventListener("pointermove", this.onMove)
      this.canvas.removeEventListener("pointerup", this.onUp)
      this.canvas.removeEventListener("pointercancel", this.onUp)
      this.canvas.removeEventListener("pointerleave", this.onUp)
      window.removeEventListener("resize", this.onResize)
      window.removeEventListener("keydown", this.onKey)
      window.removeEventListener("beforeunload", this.onCleanup)
      this.host.innerHTML = ""
      this.live = null
      this.strokes = []
      this.listeners.clear()
    }

    onCleanup() {
      this.persist(true)
    }

    /* ---------------- input ---------------- */

    pointOf(event) {
      if (!this.rect) this.rect = this.canvas.getBoundingClientRect()
      const x = clamp(event.clientX - this.rect.left, 0, this.w)
      const y = clamp(event.clientY - this.rect.top, 0, this.h)
      return { x, y, t: event.timeStamp }
    }

    pressureOf(event) {
      if (event.pointerType === "mouse") return 0.5
      return event.pressure > 0 ? event.pressure : 0.5
    }

    /* 最近 1.5s 内有笔，就把随后的触摸当手掌忽略。 */
    accepting(event) {
      if (event.pointerType === "pen") {
        this.lastPenAt = performance.now()
        return true
      }
      if (event.pointerType === "touch" && performance.now() - this.lastPenAt < 1500) return false
      return true
    }

    onDown(event) {
      if (event.button !== 0 || this.live || !this.accepting(event)) return
      try {
        this.canvas.setPointerCapture(event.pointerId)
      } catch {
        /* 某些笔驱动不支持捕获 */
      }
      this.rect = this.canvas.getBoundingClientRect()
      const point = this.pointOf(event)
      point.w = this.widthOf(point, this.pressureOf(event))
      this.live = { points: [point], pressure: this.pressureOf(event), last: point }
      this.drawDot(point)
      event.preventDefault()
    }

    onMove(event) {
      if (!this.live || !this.accepting(event)) return
      const events = typeof event.getCoalescedEvents === "function" ? event.getCoalescedEvents() : []
      const samples = events.length ? events : [event]
      for (const sample of samples) {
        const point = this.pointOf(sample)
        const pressure = this.pressureOf(sample)
        const last = this.live.points[this.live.points.length - 1]
        if (Math.hypot(point.x - last.x, point.y - last.y) < MIN_STEP) continue
        point.w = this.widthOf(point, pressure, last)
        this.live.points.push(point)
        this.drawLiveTail()
      }
      event.preventDefault()
    }

    onUp(event) {
      if (!this.live) return
      const points = this.live.points
      const last = points[points.length - 1]
      const cancelled = event.type === "pointercancel" || event.type === "pointerleave"
      if (!cancelled) {
        const end = this.pointOf(event)
        if (Math.hypot(end.x - last.x, end.y - last.y) >= MIN_STEP) {
          end.w = last.w
          points.push(end)
          this.drawLiveTail()
        }
      }
      try {
        this.canvas.releasePointerCapture(event.pointerId)
      } catch {
        /* 指针已释放 */
      }
      const tail = points[points.length - 1]
      if (points.length <= 2 && Math.hypot(points[0].x - tail.x, points[0].y - tail.y) < 2.2) {
        this.drawDot(tail)
      } else {
        this.drawStrokeEnd(points)
      }
      this.strokes.push({ points: points.map((p) => ({ x: p.x, y: p.y, w: p.w })) })
      this.revision++
      this.emit()
      this.live = null
      this.persist()
      this.canvas.style.cursor = "crosshair"
    }

    /* ---------------- width ---------------- */

    widthOf(point, pressure, previous) {
      const distance = previous ? Math.hypot(point.x - previous.x, point.y - previous.y) : 0
      const dt = previous ? Math.max(1, point.t - previous.t) : 16
      const speed = distance / dt
      const taper = clamp(1.12 - speed * 0.09, 0.72, 1.12)
      const gain = 0.34 + 0.92 * clamp(pressure, 0.02, 1)
      return clamp(BASE_WIDTH * gain * taper, 0.55, 6.2)
    }

    /* ---------------- drawing ---------------- */

    strokeStyle(width) {
      this.ctx.strokeStyle = this.config.ink
      this.ctx.fillStyle = this.config.ink
      this.ctx.lineWidth = width
      this.ctx.lineCap = "round"
      this.ctx.lineJoin = "round"
    }

    drawDot(point) {
      this.ctx.beginPath()
      this.ctx.fillStyle = this.config.ink
      this.ctx.arc(point.x, point.y, Math.max(0.45, (point.w || BASE_WIDTH) / 2), 0, Math.PI * 2)
      this.ctx.fill()
    }

    /*
     * 中点二次曲线：每段 [mid(a,b) → b → mid(b,c)] 用 b 的宽度。
     * 增量绘制与整幅重绘走同一套几何，撤销/缩放后不会变形。
     */
    drawMidSegment(a, b, c) {
      const start = mid(a, b)
      const end = mid(b, c)
      this.strokeStyle(b.w)
      this.ctx.beginPath()
      this.ctx.moveTo(start.x, start.y)
      this.ctx.quadraticCurveTo(b.x, b.y, end.x, end.y)
      this.ctx.stroke()
    }

    drawLiveTail() {
      const points = this.live.points
      const n = points.length
      if (n < 3) return
      this.drawMidSegment(points[n - 3], points[n - 2], points[n - 1])
    }

    drawStrokeEnd(points) {
      const n = points.length
      if (n < 2) return
      const head = mid(points[n - 2], points[n - 1])
      this.strokeStyle(points[n - 1].w)
      this.ctx.beginPath()
      this.ctx.moveTo(head.x, head.y)
      this.ctx.lineTo(points[n - 1].x, points[n - 1].y)
      this.ctx.stroke()
    }

    replayStroke(stroke) {
      const points = stroke.points || []
      if (!points.length) return
      if (points.length === 1) {
        this.drawDot(points[0])
        return
      }
      this.drawDot(points[0])
      for (let i = 1; i < points.length - 1; i++) {
        this.drawMidSegment(points[i - 1], points[i], points[i + 1])
      }
      this.drawStrokeEnd(points)
    }

    redraw() {
      /* 画布保持透明：纸张/点阵在背景层，导出时不会混进网格噪点。 */
      this.ctx.setTransform(1, 0, 0, 1, 0, 0)
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
      for (const stroke of this.strokes) this.replayStroke(stroke)
      if (this.live && this.live.points.length > 1) {
        this.replayStroke({ points: this.live.points })
      }
    }

    /* ---------------- layout ---------------- */

    onResize() {
      cancelAnimationFrame(this.frame)
      this.frame = requestAnimationFrame(() => this.resize())
    }

    resize() {
      const width = Math.max(1, Math.round(this.host.clientWidth || window.innerWidth))
      const height = Math.max(1, Math.round(this.host.clientHeight || window.innerHeight))
      const dpr = clamp(window.devicePixelRatio || 1, 1, 2.5)
      if (width === this.w && height === this.h && dpr === this.dpr) return
      this.w = width
      this.h = height
      this.dpr = dpr
      this.canvas.width = Math.round(width * dpr)
      this.canvas.height = Math.round(height * dpr)
      this.canvas.style.width = width + "px"
      this.canvas.style.height = height + "px"
      this.ctx = this.canvas.getContext("2d")
      this.rect = null
      this.redraw()
      this.emit()
    }

    /* ---------------- public API ---------------- */

    /** 笔迹包围盒（CSS 像素，含笔宽）；没有笔迹时返回 null。 */
    inkBounds() {
      let x0 = Infinity
      let y0 = Infinity
      let x1 = -Infinity
      let y1 = -Infinity
      const add = (points) => {
        for (const p of points || []) {
          const r = Math.max(1, p.w || BASE_WIDTH) / 2
          if (p.x - r < x0) x0 = p.x - r
          if (p.y - r < y0) y0 = p.y - r
          if (p.x + r > x1) x1 = p.x + r
          if (p.y + r > y1) y1 = p.y + r
        }
      }
      for (const stroke of this.strokes) add(stroke.points)
      if (this.live) add(this.live.points)
      return Number.isFinite(x0) ? { x0, y0, x1, y1 } : null
    }

    /**
     * 导出 PNG。
     * @param {{trim?: boolean, max?: number}} [options]
     *   trim=true 按墨迹包围盒裁剪（默认），false 导出整页；
     *   max 限制输出长边（默认 1280），只缩小不放大。
     */
    screenshot({ trim = true, max = 1280 } = {}) {
      /* 另开一张画布合成，保证导出只含纸张 + 笔迹，不含页面 UI。 */
      const out = document.createElement("canvas")

      let sx = 0
      let sy = 0
      let sw = this.canvas.width
      let sh = this.canvas.height
      if (trim) {
        const bounds = this.inkBounds()
        if (bounds) {
          const pad = Math.round(24 * this.dpr)
          sx = Math.max(0, Math.floor(bounds.x0 * this.dpr) - pad)
          sy = Math.max(0, Math.floor(bounds.y0 * this.dpr) - pad)
          const ex = Math.min(this.canvas.width, Math.ceil(bounds.x1 * this.dpr) + pad)
          const ey = Math.min(this.canvas.height, Math.ceil(bounds.y1 * this.dpr) + pad)
          sw = Math.max(1, ex - sx)
          sh = Math.max(1, ey - sy)
        }
      }

      const limit = clamp(Number(max) || 1280, 160, 4096)
      const scale = Math.min(1, limit / Math.max(sw, sh))
      out.width = Math.max(1, Math.round(sw * scale))
      out.height = Math.max(1, Math.round(sh * scale))

      const ctx = out.getContext("2d")
      if (!ctx) throw new Error("canvas 2d 不可用")
      /* 导出用纯白底：没有纸张色偏，也没有页面点阵。 */
      ctx.fillStyle = EXPORT_PAPER
      ctx.fillRect(0, 0, out.width, out.height)
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = "high"
      ctx.drawImage(this.canvas, sx, sy, sw, sh, 0, 0, out.width, out.height)
      return out.toDataURL("image/png")
    }

    status() {
      return {
        width: Math.round(this.w * this.dpr),
        height: Math.round(this.h * this.dpr),
        strokes: this.strokes.length,
        revision: this.revision,
      }
    }

    clear() {
      this.strokes = []
      this.revision++
      this.redraw()
      this.persist(true)
      this.emit()
    }

    undo() {
      if (!this.strokes.length) return false
      this.strokes.pop()
      this.revision++
      this.redraw()
      this.persist(true)
      this.emit()
      return true
    }

    onChange(fn) {
      if (typeof fn !== "function") return () => {}
      this.listeners.add(fn)
      return () => this.listeners.delete(fn)
    }

    emit() {
      for (const fn of [...this.listeners]) {
        try {
          fn(this.status())
        } catch {
          /* 监听方异常不影响画板 */
        }
      }
    }

    /* ---------------- persistence ---------------- */

    persist(force = false) {
      const now = Date.now()
      if (!force && now - this.lastStoreAt < 450) return
      this.lastStoreAt = now
      try {
        localStorage.setItem(STORE_KEY, JSON.stringify({ v: 1, strokes: this.strokes }))
      } catch {
        /* 隐私模式 / 配额满：不影响画笔 */
      }
    }

    restore() {
      try {
        const raw = localStorage.getItem(STORE_KEY)
        if (!raw) return
        const value = JSON.parse(raw)
        if (!value || !Array.isArray(value.strokes)) return
        this.strokes = value.strokes
          .filter((stroke) => stroke && Array.isArray(stroke.points) && stroke.points.length)
          .map((stroke) => ({
            points: stroke.points
              .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
              .map((p) => ({ x: p.x, y: p.y, w: Number.isFinite(p.w) ? p.w : BASE_WIDTH })),
          }))
          .filter((stroke) => stroke.points.length)
        this.revision = this.strokes.length
      } catch {
        this.strokes = []
      }
    }

    onKey(event) {
      const key = String(event.key || "").toLowerCase()
      if ((event.ctrlKey || event.metaKey) && key === "z") {
        event.preventDefault()
        this.undo()
      }
    }
  }

  let board = null

  function mount(host, options = {}) {
    if (board) {
      if (board.host === host) return board
      board.destroy()
    }
    const element = host || document.querySelector("[data-ink-stage]") || document.getElementById("stage")
    if (!element) throw new Error("墨板需要挂载容器")
    board = new InkBoard(element, options)
    return board
  }

  const api = {
    mount,
    unmount() {
      board?.destroy()
      board = null
    },
    screenshot(options) {
      if (!board) throw new Error("墨板还没有挂载")
      return board.screenshot(options)
    },
    inkBounds() {
      return board ? board.inkBounds() : null
    },
    status() {
      return board ? board.status() : { width: 0, height: 0, strokes: 0, revision: 0 }
    },
    clear() {
      board?.clear()
    },
    undo() {
      return board?.undo() || false
    },
    onChange(fn) {
      return board ? board.onChange(fn) : () => {}
    },
    get mounted() {
      return !!board
    },
    get instance() {
      return board
    },
  }

  window.InkBoard = api

  /* 独立端口：直接挂载；Work 容器：注册 mount 生命周期（同一份文件两用）。 */
  if (typeof window.Work !== "undefined" && window.Work && typeof window.Work.register === "function") {
    window.Work.register({
      mount(context) {
        const host = context && context.stage ? context.stage : document.getElementById("stage")
        const view = readConfig(context && context.viewDoc)
        api.mount(host, view)
        requestAnimationFrame(() => {
          if (context && typeof context.ready === "function") context.ready()
        })
      },
      destroy() {
        api.unmount()
      },
    })
  } else {
    const start = () => {
      const host = document.querySelector("[data-ink-stage]") || document.getElementById("stage") || document.body
      if (!host) return
      api.mount(host, readConfig(window.__INK_BOARD_VIEW__))
    }
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true })
    else start()
  }
})()
