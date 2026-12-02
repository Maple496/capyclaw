/**
 * 真实浏览器端到端检查（可选，不属于日常单测）：
 *   node test/e2e.cjs [http://127.0.0.1:39317]
 *
 * 需要能启动 Chromium（普通终端里直接跑即可；DSH 沙箱内启动浏览器会被
 * 系统命名管道限制拦住）。会画出两笔、调用 ink_screenshot、把工具返回的
 * PNG 落盘，并截一张页面 UI 图到 test/.artifacts/。
 */
const { chromium } = require("playwright")
const fs = require("fs")
const path = require("path")

const BASE = process.argv[2] || "http://127.0.0.1:39317"
const OUT = path.join(__dirname, ".artifacts")

async function mcp(payload) {
  const response = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(payload),
  })
  const text = await response.text()
  if (!response.ok) throw new Error("mcp http " + response.status + ": " + text)
  return JSON.parse(text)
}

async function callTool(name, args = {}) {
  await mcp({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "e2e", version: "1" } },
  })
  return mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } })
}

;(async () => {
  fs.mkdirSync(OUT, { recursive: true })
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
  const errors = []
  page.on("pageerror", (error) => errors.push(String(error)))
  page.on("console", (message) => {
    if (message.type() === "error") errors.push("console: " + message.text())
  })

  await page.goto(BASE + "/", { waitUntil: "load" })
  await page.waitForFunction(() => window.InkBoard && window.InkBoard.mounted)
  await page.waitForFunction(() => document.querySelector("#status")?.dataset.connected === "1", null, {
    timeout: 5000,
  })

  const box = await page.locator("#stage").boundingBox()
  if (!box) throw new Error("stage 不存在")

  const pen = [[0.22, 0.3], [0.34, 0.38], [0.46, 0.3], [0.58, 0.4], [0.7, 0.32]]
  await page.mouse.move(box.x + box.width * pen[0][0], box.y + box.height * pen[0][1])
  await page.mouse.down()
  for (let i = 0; i < pen.length - 1; i++) {
    const [x0, y0] = pen[i]
    const [x1, y1] = pen[i + 1]
    for (let step = 1; step <= 24; step++) {
      const t = step / 24
      await page.mouse.move(
        box.x + box.width * (x0 + (x1 - x0) * t),
        box.y + box.height * (y0 + (y1 - y0) * t + Math.sin(t * Math.PI) * 0.03),
      )
    }
  }
  await page.mouse.up()

  await page.mouse.move(box.x + box.width * 0.26, box.y + box.height * 0.68)
  await page.mouse.down()
  for (let step = 1; step <= 30; step++) {
    const t = step / 30
    await page.mouse.move(box.x + box.width * (0.26 + t * 0.48), box.y + box.height * 0.68)
  }
  await page.mouse.up()

  const stats = await page.evaluate(() => {
    const status = window.InkBoard.status()
    const canvas = document.querySelector("#stage canvas")
    const ctx = canvas.getContext("2d")
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    let dark = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 0 && data[i] < 90 && data[i + 1] < 90 && data[i + 2] < 100) dark++
    }
    return { status, darkPixels: dark, canvas: { width: canvas.width, height: canvas.height } }
  })
  if (!stats.status.strokes) throw new Error("没有记录到笔迹")
  if (stats.darkPixels < 500) throw new Error("画布上的墨迹像素过少: " + stats.darkPixels)

  await page.screenshot({ path: path.join(OUT, "ink-board-ui.png") })

  const result = await callTool("ink_screenshot")
  if (result.result.isError) throw new Error("工具失败: " + JSON.stringify(result.result.content))
  const content = result.result.content
  if (content[0].type !== "image") throw new Error("图片必须排在文本前面: " + JSON.stringify(content))
  const image = content[0]
  const text = content[1].text
  if (!image.data) throw new Error("工具没有返回图片")
  const saved = text.trim()
  if (!/\.png$/.test(saved) || !fs.existsSync(saved)) throw new Error("工具没有落盘 PNG: " + text)
  if (/×|笔/.test(text)) throw new Error("结果文本不应带尺寸/笔画数: " + text)
  const buffer = Buffer.from(image.data, "base64")
  fs.writeFileSync(path.join(OUT, "ink-capture-shot.png"), buffer)

  const dims = { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
  if (Math.max(dims.width, dims.height) > 1280) throw new Error("导出长边超过 1280: " + JSON.stringify(dims))
  if (dims.width >= stats.canvas.width && dims.height >= stats.canvas.height) {
    throw new Error("导出没有裁剪，仍是整页: " + JSON.stringify(dims))
  }

  /* 工具返回的就是墨板导出图：纯白底、有墨迹。 */
  const shotStats = await page.evaluate(async (base64) => {
    const img = new Image()
    img.src = "data:image/png;base64," + base64
    await img.decode()
    const canvas = document.createElement("canvas")
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext("2d")
    ctx.drawImage(img, 0, 0)
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    let dark = 0
    let white = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] < 90 && data[i + 1] < 90 && data[i + 2] < 100) dark++
      if (data[i] === 255 && data[i + 1] === 255 && data[i + 2] === 255) white++
    }
    return {
      dark,
      white,
      total: canvas.width * canvas.height,
      width: canvas.width,
      height: canvas.height,
      corner: [data[0], data[1], data[2], data[3]],
    }
  }, image.data)
  if (shotStats.dark < 300) throw new Error("导出图里没有墨迹: " + JSON.stringify(shotStats))
  if (shotStats.corner[0] !== 255 || shotStats.corner[1] !== 255 || shotStats.corner[2] !== 255) {
    throw new Error("导出图背景不是纯白: " + JSON.stringify(shotStats.corner))
  }
  if (shotStats.white / shotStats.total < 0.5) throw new Error("导出图白色背景占比过低: " + JSON.stringify(shotStats))

  const transcribe = await callTool("ink_transcribe")
  if (transcribe.result.isError) throw new Error("转写工具失败: " + JSON.stringify(transcribe.result.content))
  const tContent = transcribe.result.content
  if (tContent[0].type !== "image" || !/只转写/.test(tContent[1].text)) {
    throw new Error("转写结果结构不对: " + JSON.stringify(tContent.map((item) => item.type)))
  }
  const tBuffer = Buffer.from(tContent[0].data, "base64")
  const tDims = { width: tBuffer.readUInt32BE(16), height: tBuffer.readUInt32BE(20) }
  if (Math.max(tDims.width, tDims.height) > 1280) throw new Error("转写图长边超过 1280: " + JSON.stringify(tDims))
  fs.writeFileSync(path.join(OUT, "ink-capture-transcribe.png"), tBuffer)

  const status = await callTool("ink_status")
  const statusText = status.result.content[0].text
  if (!/墨板在线/.test(statusText)) throw new Error("状态不是在线: " + statusText)
  const statusJson = JSON.parse(statusText.slice(statusText.indexOf("{")))
  if (statusJson.page.strokes !== 2) throw new Error("状态里的笔画数不对: " + statusText)

  const report = {
    pageStatus: await page.locator("#status-text").innerText(),
    page: stats.status,
    canvas: stats.canvas,
    darkPixels: stats.darkPixels,
    exported: { ...shotStats, dims, bytes: buffer.length, saved },
    transcribe: { dims: tDims, bytes: tBuffer.length },
    pageErrors: errors,
  }
  fs.writeFileSync(path.join(OUT, "e2e-result.json"), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
  if (errors.length) throw new Error("页面报错: " + errors.join(" | "))
  await browser.close()
})().catch((error) => {
  console.error("E2E FAILED:", error.stack || error.message || error)
  process.exit(1)
})
