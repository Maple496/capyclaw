import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import zlib from "node:zlib"

import { startInkService } from "../lib/server.mjs"

/* ---------- 最小 PNG 编码器（只为测试回传的图片） ---------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const name = Buffer.from(type, "ascii")
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0)
  return Buffer.concat([length, name, data, crc])
}

function makePng(width, height, rgb = [28, 28, 34]) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const row = Buffer.alloc(1 + width * 3)
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = rgb[0]
    row[2 + x * 3] = rgb[1]
    row[3 + x * 3] = rgb[2]
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

/* ---------- 测试装置 ---------- */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ink-capture-test-"))
const home = path.join(tmp, "home")
let svc = null
let base = ""

function mcpUrl() {
  return base + "mcp"
}

async function rpc(payload) {
  const response = await fetch(mcpUrl(), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(payload),
  })
  const text = await response.text()
  assert.equal(response.status, 200, "MCP HTTP " + response.status + ": " + text)
  return JSON.parse(text)
}

async function callTool(name, args = {}) {
  return rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } })
}

async function post(pathname, body) {
  const response = await fetch(base + pathname, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  return response.json()
}

before(async () => {
  svc = await startInkService({ port: 0, home, quiet: true, logger: { log() {} } })
  base = svc.url
})

after(async () => {
  await svc?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/* ---------- 用例 ---------- */

test("端口同时提供画面页、健康检查与 MCP", async () => {
  const page = await fetch(base)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /墨板/)
  assert.match(html, /board\.js/)
  assert.match(html, /editor\.js/)

  const health = await (await fetch(base + "healthz")).json()
  assert.equal(health.service, "ink-capture")
  assert.equal(health.connected, false)

  const init = await rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  })
  assert.equal(init.result.serverInfo.name, "ink-capture")

  const listed = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
  const names = listed.result.tools.map((tool) => tool.name)
  assert.deepEqual(names.sort(), ["ink_screenshot", "ink_status", "ink_transcribe"])
})

test("页面未打开时，取图失败信息明确", async () => {
  const result = await callTool("ink_screenshot")
  assert.equal(result.result.isError, true)
  assert.match(result.result.content[0].text, /墨板页面还没有打开|取图超时/)
})

test("页面认领 → 取图 → 存 PNG → 返回图片内容（并发串行）", async () => {
  const size = 120
  const height = 80
  const claim = await post("api/ink/claim", {
    id: "page-1",
    force: true,
    meta: { width: size, height, strokes: 3 },
  })
  assert.equal(claim.ok, true)

  const status = await callTool("ink_status")
  assert.match(status.result.content[0].text, /墨板在线/)
  const statusJson = JSON.parse(status.result.content[0].text.slice(status.result.content[0].text.indexOf("{")))
  assert.equal(statusJson.page.width, size)
  assert.equal(statusJson.page.strokes, 3)

  const png = makePng(size, height)
  const dataUrl = "data:image/png;base64," + png.toString("base64")

  /* 模拟墨板页面：长轮询接取图请求，收到就回传 PNG。 */
  let last = 0
  let lastOptions = null
  let running = true
  const controller = new AbortController()
  const pageLoop = (async () => {
    while (running) {
      const response = await fetch(base + "api/ink/watch?shot=" + last + "&timeout=10", {
        signal: controller.signal,
      })
      const body = await response.json()
      lastOptions = body.shot_options || null
      if (body.shot_req > last) {
        last = body.shot_req
        await post("api/ink/shot", { req: last, data: dataUrl })
      }
    }
  })().catch(() => {})

  const [first, second] = await Promise.all([callTool("ink_screenshot"), callTool("ink_screenshot")])

  for (const [index, result] of [first, second].entries()) {
    assert.equal(result.result.isError, undefined, "tool " + index + " failed: " + JSON.stringify(result))
    const content = result.result.content
    assert.equal(content[0].type, "image", "图片必须排在文本前面")
    const image = content[0]
    const text = content[1].text
    assert.equal(image.mimeType, "image/png")
    assert.equal(image.data, png.toString("base64"), "回传的图片内容必须与页面一致")
    assert.ok(!/×|笔/.test(text), "结果文本不应再带尺寸/笔画数: " + text)

    const match = text.match(/([A-Za-z]:\\[^\n]+\.png)/)
    assert.ok(match, "文本里应有 PNG 绝对路径: " + text)
    const saved = match[1]
    assert.equal(text.trim(), saved, "文本应只有一行路径")
    assert.ok(fs.existsSync(saved), "PNG 未落盘: " + saved)
    assert.deepEqual(fs.readFileSync(saved), png, "落盘内容必须与回传一致")
  }

  const filesAfterShots = fs.readdirSync(path.join(home, "shots")).filter((name) => name.endsWith(".png"))
  assert.equal(filesAfterShots.length, 2)

  /* 只转写模式：回图片 + 固定转写提示，不落盘、不带路径。 */
  const transcribe = await callTool("ink_transcribe")
  assert.equal(transcribe.result.isError, undefined)
  assert.equal(transcribe.result.content[0].type, "image")
  assert.match(transcribe.result.content[1].text, /只转写/)
  assert.ok(!/[A-Za-z]:\\/.test(transcribe.result.content[1].text), "转写模式不应返回路径")
  const filesAfterTranscribe = fs.readdirSync(path.join(home, "shots")).filter((name) => name.endsWith(".png"))
  assert.equal(filesAfterTranscribe.length, 2, "转写模式不应新建文件")

  /* full + max：确认页面收到的 shot_options 与服务端一致。 */
  const full = await callTool("ink_screenshot", { full: true, max: 640 })
  assert.equal(full.result.isError, undefined)
  assert.deepEqual(lastOptions, { trim: false, max: 640 })

  running = false
  controller.abort()
  await pageLoop

  const files = fs.readdirSync(path.join(home, "shots")).filter((name) => name.endsWith(".png"))
  assert.ok(files.length >= 3, "三次截图应各有文件")

  const released = await post("api/ink/release", { id: "page-1" })
  assert.equal(released.ok, true)
  const offline = await callTool("ink_status")
  assert.match(offline.result.content[0].text, /未连接/)
})

test("同端口重复启动会复用现有实例", async () => {
  const again = await startInkService({ port: svc.port, home, quiet: true, logger: { log() {} } })
  assert.equal(again.reused, true)
  assert.equal(again.url, svc.url)
  await again.close()
})
