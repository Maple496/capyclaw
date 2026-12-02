/**
 * 墨板取图服务（独立端口 39317）。
 *
 * 和 PPTist 工作台同一条思路：
 *   - 本进程在 127.0.0.1:<port> 上同时提供「画面页」与 MCP（/mcp）；
 *   - DSH 通过 MCP 工具 ink_screenshot 发起一次取图；
 *   - 服务把请求交给已打开的墨板页面，页面合成 PNG 回传；
 *   - 工具把 PNG 存到本机并作为图片内容返回给 DSH。
 *
 * 与 PPT/Canvas 工作台的区别：没有任何写工具。DSH 只读画面，不修改
 * 这个端口的内容 —— 页面上的笔迹只由人来画。
 *
 * 可独立运行：node lib/server.mjs [--port 39317] [--dir <home>]
 */
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { readBody, send, sendBytes, sendText, sleep } from "./http.mjs"
import { createMcpHandler } from "./mcp.mjs"

export const SERVICE = "ink-capture"
export const DEFAULT_PORT = 39317
export const DEFAULT_HOME = path.join(os.homedir(), ".dsh-ink-capture")
const MAX_SHOT_BYTES = 8 * 1024 * 1024
const OWNER_TTL_MS = 10_000
const SHOT_TIMEOUT_MS = 12_000

/**
 * 工具面（对外名字固定，不含前缀）。宿主可以把它们直接注册进 DSH 的
 * 原生工具表（foundation `tool-provider@1`），不必再配一个固定端口的
 * MCP 客户端 row —— 那个 URL 在插件挂到前缀后就不再成立了。
 */
export const INK_TOOLS = [
  {
    name: "ink_screenshot",
    description: "取墨板当前画面（PNG）。默认裁到笔迹范围；full=true 取整页，max 限制长边。",
    inputSchema: {
      type: "object",
      properties: {
        full: { type: "boolean" },
        max: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ink_transcribe",
    description: "取墨板画面，仅用于转写其中的文字。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "ink_status",
    description: "墨板状态：是否在线、尺寸、笔画数、最近截图。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
]

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
}

function nowStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0")
  return (
    date.getFullYear() +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    "-" +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds()) +
    "-" +
    String(date.getMilliseconds()).padStart(3, "0")
  )
}

function decodeDataUrl(dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) {
    throw new Error("页面回传的不是图片数据")
  }
  const comma = dataUrl.indexOf(",")
  const buffer = Buffer.from(dataUrl.slice(comma + 1), "base64")
  if (!buffer.length) throw new Error("画面为空")
  if (buffer.length > MAX_SHOT_BYTES) throw new Error("画面过大（超过 8MB）")
  return buffer
}

export async function startInkService({
  port = DEFAULT_PORT,
  host = "127.0.0.1",
  home = DEFAULT_HOME,
  editorDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "editor"),
  logger = console,
  quiet = false,
  attach = false,
  baseUrl = null,
} = {}) {
  const shotsDir = path.join(home, "shots")
  fs.mkdirSync(shotsDir, { recursive: true })

  /* attach 模式下不自建监听，对外地址由宿主决定（例如
   * http://127.0.0.1:10170/plugins/ink-capture-board/）。有了它，日志、错误提示
   * 与 ink_status 里的地址都指向宿主前缀，而不是一个并不存在的端口。 */
  let publicBase = typeof baseUrl === "string" && baseUrl ? baseUrl.replace(/\/+$/, "") + "/" : null
  const selfUrl = (pathname = "") => (publicBase ? publicBase + pathname : "http://" + host + ":" + port + "/" + pathname)

  const owner = { current: null }
  const state = {
    shotReq: 0,
    shot: { req: 0, data: "" },
    shotOptions: { trim: true, max: 1280 },
    lastShot: null,
    waiters: new Set(),
    watching: 0,
  }
  const assets = new Map()
  let closed = false
  let server = null
  /* 并发取图会互相覆盖 shot_req：串成一条链，一次只取一张。 */
  let shotChain = Promise.resolve()
  const serializeShot = (fn) => {
    const run = shotChain.then(fn, fn)
    shotChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const log = (...args) => {
    if (!quiet) logger.log(...args)
  }

  function notify() {
    for (const fn of [...state.waiters]) {
      try {
        fn()
      } catch {
        /* 单个等待方异常不影响其他等待 */
      }
    }
    state.waiters.clear()
  }

  function waitForChange(timeoutMs) {
    return new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        state.waiters.delete(finish)
        resolve()
      }
      const timer = setTimeout(finish, Math.max(0, timeoutMs))
      state.waiters.add(finish)
    })
  }

  function ownerFresh() {
    return !!owner.current && Date.now() - owner.current.ts < OWNER_TTL_MS
  }

  /* 有长轮询挂着 = 页面还活着。后台标签页的 3s 心跳会被浏览器节流，
     但 watch 是网络请求，不受定时器节流影响，所以它更可靠。 */
  function connected() {
    return ownerFresh() || state.watching > 0
  }

  function pageMeta() {
    const meta = owner.current && owner.current.meta
    if (!meta || typeof meta !== "object") return null
    return {
      width: Number(meta.width) || 0,
      height: Number(meta.height) || 0,
      strokes: Number(meta.strokes) || 0,
    }
  }

  function claim(id, force, meta) {
    const current = owner.current
    if (current && current.id !== id && !force && ownerFresh()) {
      return { ok: false, owner: current.id }
    }
    owner.current = {
      id,
      ts: Date.now(),
      meta: meta && typeof meta === "object" ? meta : null,
    }
    notify()
    return { ok: true, owner: id }
  }

  function release(id) {
    if (owner.current && owner.current.id === id) {
      owner.current = null
      notify()
    }
    return { ok: true }
  }

  async function waitForPage(timeoutMs = 2500) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && !connected()) {
      await sleep(120)
    }
    return connected()
  }

  async function requestShot({ timeoutMs = SHOT_TIMEOUT_MS, trim = true, max = 1280 } = {}) {
    if (!connected() && !(await waitForPage())) {
      throw new Error(
        "墨板页面还没有打开。请先在浏览器打开 " + selfUrl() + " 画上笔迹，再让 DSH 取图。",
      )
    }
    const limit = Number(max)
    state.shotOptions = {
      trim: trim !== false,
      max: Number.isFinite(limit) ? Math.min(4096, Math.max(160, Math.round(limit))) : 1280,
    }
    const req = ++state.shotReq
    state.shot = { req: 0, data: "" }
    notify()
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (state.shot.req === req && state.shot.data) {
        return { req, data: state.shot.data, page: pageMeta() }
      }
      await waitForChange(Math.min(500, Math.max(40, deadline - Date.now())))
    }
    throw new Error(
      "取图超时：墨板页面可能已关闭，或在后台被浏览器节流。请把墨板标签页切到前台再重试。",
    )
  }

  function saveShot(buffer) {
    const base = "ink-" + nowStamp()
    let file = path.join(shotsDir, base + ".png")
    for (let index = 2; fs.existsSync(file); index++) {
      file = path.join(shotsDir, base + "-" + index + ".png")
    }
    fs.writeFileSync(file, buffer)
    state.lastShot = file
    return file
  }

  /* ---------------- MCP tools ---------------- */

  const tools = INK_TOOLS

  async function callTool(name, args = {}) {
    if (name === "ink_screenshot") {
      const shot = await serializeShot(() =>
        requestShot({ trim: args.full !== true, max: args.max }),
      )
      const buffer = decodeDataUrl(shot.data)
      const file = saveShot(buffer)
      /* 只回图片 + 一行路径：不写尺寸/笔画数/流程说明，避免把模型带进“任务模式”。 */
      return {
        content: [
          { type: "image", data: buffer.toString("base64"), mimeType: "image/png" },
          { type: "text", text: file },
        ],
      }
    }

    if (name === "ink_transcribe") {
      const shot = await serializeShot(() => requestShot({ trim: true, max: 1280 }))
      const buffer = decodeDataUrl(shot.data)
      return {
        content: [
          { type: "image", data: buffer.toString("base64"), mimeType: "image/png" },
          {
            type: "text",
            text: "只转写画面中的文字；不要解释取图过程、不要读取文件、不要描述工具。",
          },
        ],
      }
    }

    if (name === "ink_status") {
      const page = pageMeta()
      const payload = {
        connected: connected(),
        editor: publicBase || "http://127.0.0.1:" + port + "/",
        page,
        shot_req: state.shotReq,
        last_shot: state.lastShot,
      }
      return {
        content: [
          {
            type: "text",
            text:
              (payload.connected ? "墨板在线。" : "墨板页面未连接（或已超过 10s 无心跳）。") +
              "\n" +
              JSON.stringify(payload, null, 2),
          },
        ],
      }
    }

    throw new Error("未知工具: " + String(name))
  }

  const mcp = createMcpHandler({
    tools,
    callTool,
    serverInfo: { name: SERVICE, version: "0.2.0" },
    instructions: "墨板画面，只读。",
  })

  /* ---------------- 静态资源 ---------------- */

  function readAsset(name) {
    let entry = assets.get(name)
    if (entry) return entry
    const file = path.join(editorDir, name)
    if (!file.startsWith(editorDir)) return null
    try {
      entry = {
        buffer: fs.readFileSync(file),
        type: CONTENT_TYPES[path.extname(file)] || "application/octet-stream",
      }
    } catch {
      entry = null
    }
    assets.set(name, entry)
    return entry
  }

  function serveAsset(req, res, name) {
    const entry = readAsset(name)
    if (!entry) return sendText(req, res, 404, "not found")
    return sendBytes(req, res, 200, entry.buffer, entry.type)
  }

  /* ---------------- 路由 ---------------- */

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} [mountedUrl] 宿主已裁掉挂载前缀的 URL（挂前缀时才有）
   */
  async function route(req, res, mountedUrl) {
    let url
    try {
      url = mountedUrl instanceof URL
        ? mountedUrl
        : new URL(req.url || "/", "http://" + host + ":" + port)
    } catch {
      return send(req, res, 400, { ok: false, error: "bad url" })
    }
    const pathname = url.pathname
    const method = req.method || "GET"

    if (pathname === "/healthz") {
      return send(req, res, 200, {
        ok: true,
        service: SERVICE,
        pid: process.pid,
        url: publicBase || "http://" + host + ":" + port + "/",
        port,
        attached: !!publicBase,
        connected: connected(),
        page: pageMeta(),
        shot_req: state.shotReq,
        last_shot: state.lastShot,
      })
    }

    if (pathname === "/mcp") return mcp(req, res)

    if (pathname === "/" || pathname === "/index.html") return serveAsset(req, res, "index.html")
    if (pathname === "/board.js") return serveAsset(req, res, "board.js")
    if (pathname === "/editor.js") return serveAsset(req, res, "editor.js")
    if (pathname === "/favicon.ico") {
      res.writeHead(204, { "cache-control": "no-store" })
      return res.end()
    }

    if (pathname === "/api/ink" || pathname.startsWith("/api/ink/")) {
      const sub = pathname.slice("/api/ink".length) || "/"

      if (sub === "/status" && (method === "GET" || method === "HEAD")) {
        return send(req, res, 200, {
          ok: true,
          connected: connected(),
          shot_req: state.shotReq,
          shot_options: state.shotOptions,
          page: pageMeta(),
          last_shot: state.lastShot,
        })
      }

      if (sub === "/watch" && (method === "GET" || method === "HEAD")) {
        const seen = parseInt(url.searchParams.get("shot") || "0", 10) || 0
        const timeoutS = Math.min(25, Math.max(1, parseInt(url.searchParams.get("timeout") || "20", 10) || 20))
        let aborted = false
        const onClose = () => {
          aborted = true
          notify()
        }
        req.on("close", onClose)
        state.watching++
        try {
          if (state.shotReq <= seen && !aborted) await waitForChange(timeoutS * 1000)
        } finally {
          state.watching--
          req.removeListener("close", onClose)
        }
        if (res.destroyed || res.writableEnded) return
        return send(req, res, 200, {
          ok: true,
          shot_req: state.shotReq,
          shot_options: state.shotOptions,
          connected: connected(),
        })
      }

      if (method !== "POST") return send(req, res, 405, { ok: false, error: "method not allowed" })

      let body
      try {
        body = await readBody(req, MAX_SHOT_BYTES)
      } catch (error) {
        const status = error && error.code === "BODY_TOO_LARGE" ? 413 : 400
        return send(req, res, status, { ok: false, error: String((error && error.message) || error) })
      }

      if (sub === "/claim") {
        const id = body && body.id
        if (typeof id !== "string" || !id || id.length > 64) {
          return send(req, res, 400, { ok: false, error: "claim 需要 1-64 位 id" })
        }
        return send(req, res, 200, claim(id, body.force === true, body.meta))
      }

      if (sub === "/release") {
        const id = body && body.id
        return send(req, res, 200, release(typeof id === "string" ? id : ""))
      }

      if (sub === "/shot") {
        const reqId = body && body.req
        if (!Number.isInteger(reqId) || reqId < 0) {
          return send(req, res, 400, { ok: false, error: "shot 需要合法 req" })
        }
        if (reqId > state.shotReq) {
          return send(req, res, 409, { ok: false, error: "shot req 超前于服务端请求" })
        }
        if (reqId < state.shotReq) {
          return send(req, res, 200, { ok: true, ignored: true })
        }
        try {
          if (body.data) decodeDataUrl(body.data)
        } catch (error) {
          return send(req, res, 400, { ok: false, error: String((error && error.message) || error) })
        }
        state.shot = { req: reqId, data: typeof body.data === "string" ? body.data : "" }
        /* 页面回传画面时顺手带上当前笔画/尺寸，保证工具描述不是旧值。 */
        if (owner.current && body.meta && typeof body.meta === "object" && !Array.isArray(body.meta)) {
          const meta = {}
          for (const key of ["width", "height", "strokes"]) {
            const value = Number(body.meta[key])
            if (Number.isFinite(value)) meta[key] = value
          }
          if (Object.keys(meta).length) owner.current.meta = meta
        }
        notify()
        return send(req, res, 200, { ok: true })
      }

      return send(req, res, 404, { ok: false, error: "not found" })
    }

    return sendText(req, res, 404, "not found")
  }

  /* ---------------- 启动 ---------------- */

  /**
   * 请求处理器：attach 模式（宿主托管前缀）与独立模式共用同一份。
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} [mountedUrl] 宿主已裁掉挂载前缀的 URL
   */
  const handler = (req, res, mountedUrl) => {
    res.on("error", () => {})
    Promise.resolve(route(req, res, mountedUrl)).catch((error) => {
      try {
        send(req, res, 500, { ok: false, error: String((error && error.message) || error) })
      } catch {
        /* response 已结束 */
      }
    })
  }

  /* attach：不自建监听。前缀/健康/关闭归宿主（foundation own-server@1 →
   * service-host 或宿主网页端口），本模块只提供 handler 与幂等 close。
   * url 只是给日志与 UI 看的，宿主挂载后由调用方用 baseUrl 覆盖。 */
  if (attach) {
    const base = typeof baseUrl === "string" && baseUrl ? baseUrl.replace(/\/+$/, "") + "/" : null
    return {
      reused: false,
      attached: true,
      port,
      url: base,
      mcpUrl: base ? base + "mcp" : null,
      home,
      shotsDir,
      handler,
      tools,
      callTool,
      server: null,
      async close() {
        if (closed) return
        closed = true
        notify()
      },
    }
  }

  const httpServer = http.createServer(handler)
  httpServer.requestTimeout = 90_000
  httpServer.headersTimeout = 30_000
  httpServer.keepAliveTimeout = 8_000

  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        httpServer.removeListener("listening", onListening)
        reject(error)
      }
      const onListening = () => {
        httpServer.removeListener("error", onError)
        resolve()
      }
      httpServer.once("error", onError)
      httpServer.once("listening", onListening)
      httpServer.listen(port, host)
    })
    server = httpServer
    const address = httpServer.address()
    if (address && typeof address === "object" && address.port) port = address.port
  } catch (error) {
    if (error && error.code === "EADDRINUSE") {
      /* 已被同一服务占用（例如 DSH 热重载重复 apply）：复用现有实例。 */
      try {
        const health = await fetch("http://" + host + ":" + port + "/healthz")
        const info = await health.json()
        if (info && info.service === SERVICE) {
          log("[ink-capture] 端口 " + port + " 已有墨板服务在运行，直接复用")
          return {
            reused: true,
            port,
            url: "http://" + host + ":" + port + "/",
            mcpUrl: "http://" + host + ":" + port + "/mcp",
            server: null,
            close: async () => {},
          }
        }
      } catch {
        /* 不是本服务：下面抛错 */
      }
      throw new Error("端口 " + port + " 已被其他进程占用，请换一个端口（--port）或先关闭占用者")
    }
    throw error
  }

  const url = "http://" + host + ":" + port + "/"
  const mcpUrl = "http://" + host + ":" + port + "/mcp"
  log("[ink-capture] 墨板页面: " + url)
  log("[ink-capture] MCP:      " + mcpUrl)

  return {
    reused: false,
    port,
    url,
    mcpUrl,
    server,
    home,
    shotsDir,
    /* 工具面：宿主可以用 tool-provider 直接注册进 DSH 工具表，
     * 不必再靠一个固定端口的 MCP row（URL 在启动时才知道）。 */
    tools,
    callTool,
    async close() {
      if (closed) return
      closed = true
      notify()
      try {
        server.closeAllConnections?.()
      } catch {
        /* ignore */
      }
      await new Promise((resolve) => server.close(() => resolve()))
      log("[ink-capture] 已关闭")
    },
  }
}

/* ---------------- CLI ---------------- */

function parseArgs(argv) {
  const options = { port: DEFAULT_PORT, home: DEFAULT_HOME }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--port" && argv[i + 1]) options.port = Number(argv[++i])
    else if (arg === "--dir" && argv[i + 1]) options.home = path.resolve(argv[++i])
    else if (arg === "--quiet") options.quiet = true
    else if (arg === "--help" || arg === "-h") {
      console.log("用法: node lib/server.mjs [--port 39317] [--dir <保存目录>] [--quiet]")
      process.exit(0)
    }
  }
  return options
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  const options = parseArgs(process.argv.slice(2))
  startInkService(options)
    .then((service) => {
      const shutdown = () => {
        service.close().finally(() => process.exit(0))
      }
      process.once("SIGINT", shutdown)
      process.once("SIGTERM", shutdown)
    })
    .catch((error) => {
      console.error("[ink-capture] 启动失败:", (error && error.message) || error)
      process.exit(1)
    })
}
