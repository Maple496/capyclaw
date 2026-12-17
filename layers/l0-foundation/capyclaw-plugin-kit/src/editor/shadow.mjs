/**
 * 影子显示器（shadow display）——平台级「保证有显示器」的兜底责任方。
 *
 * 背景：这套基建的实时像素/截图依赖一个连着租约心跳的编辑器页面（"显示即连接"）。
 * 真实用户窗口由 GUI 自动挂载；但窗口被关掉、或纯 headless 场景下就没有显示器，
 * editorConnected 永远 false，工具静默退离线渲染——用户被迫手动开窗/刷新。
 *
 * 影子显示器把这件事接管过来：服务端在「有稿件但没有真实窗口」时，自动拉起一个
 * 无头 Chromium 页加载编辑器（?shadow=1），以**礼貌 claim（force=false）**持租约、
 * 渲染真像素。真实用户窗口到来时 force 抢占，影子经 worker 'lost' 让位并被关停；
 * 用户离开后影子再自动补位。用户全程无感。
 *
 * 设计约束（生产级稳定）：
 *   - **fail-safe**：解析不到 playwright-core 或 Chromium 可执行文件 → 永久禁用并
 *     只记一条日志，reconcile 变 no-op；工具退回离线渲染（与改造前行为一致），绝不
 *     因为影子模块而让桥起不来或报错。
 *   - **不抢占**：影子永远 force=false；真实窗口（ownerLive && !ownerShadow）在场时
 *     影子立即关停让位。
 *   - **平台无关语义**：本模块不认 ppt/canvas 业务字段，hasContent/ownerLive/
 *     ownerShadow 由桥（已 import document-workbench/session）算好传入，避免 kit 反向
 *     依赖 document-workbench 造成环。
 *   - 资源回收：beforeStop/dispose 关停所有 browser；页面崩溃下次 reconcile 自动重建。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const noop = () => {}

/** 在一个 chromium-* 目录里按平台找可执行文件（优先 headless shell）。 */
function findChromeIn(dir) {
  const headlessNames = new Set(['chrome-headless-shell.exe', 'chrome-headless-shell'])
  const fullNames = new Set(['chrome.exe', 'chrome', 'Chromium'])
  let headless = null
  let full = null
  const walk = (d, depth) => {
    if (depth > 4) return
    let entries = []
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const p = path.join(d, entry.name)
      if (entry.isDirectory()) walk(p, depth + 1)
      else if (entry.isFile()) {
        if (headlessNames.has(entry.name) && !headless) headless = p
        else if (fullNames.has(entry.name) && !full) full = p
      }
    }
  }
  walk(dir, 0)
  return headless || full
}

/** 发现本机 Chromium 可执行文件：显式 env 优先，其次 ms-playwright 缓存（取最高修订）。 */
export function resolveChromiumExecutable(env = process.env) {
  const explicit = env.SHADOW_CHROMIUM_PATH || env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || env.PUPPETEER_EXECUTABLE_PATH
  if (explicit) {
    try { if (fs.existsSync(explicit)) return explicit } catch { /* ignore */ }
  }
  const roots = []
  if (env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0') roots.push(env.PLAYWRIGHT_BROWSERS_PATH)
  if (process.platform === 'win32') {
    roots.push(path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ms-playwright'))
  } else if (process.platform === 'darwin') {
    roots.push(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'))
  } else {
    roots.push(path.join(os.homedir(), '.cache', 'ms-playwright'))
  }
  let best = null
  let bestRev = -1
  let bestHeadless = false
  for (const root of roots) {
    let entries = []
    try { entries = fs.readdirSync(root) } catch { continue }
    for (const name of entries) {
      const m = /^chromium(_headless_shell)?-(\d+)$/.exec(name)
      if (!m) continue
      const rev = Number(m[2]) || 0
      const isHeadless = !!m[1]
      const exe = findChromeIn(path.join(root, name))
      if (!exe) continue
      /* 优先 headless shell（更轻），同级取最高修订。 */
      const better = isHeadless !== bestHeadless
        ? isHeadless
        : rev > bestRev
      if (!best || better) { best = exe; bestRev = rev; bestHeadless = isHeadless }
    }
  }
  return best
}

/**
 * 创建影子管理器。
 * @param {object} opts
 * @param {(msg:string)=>void} [opts.log]
 * @param {()=>Promise<{chromium:any}>} [opts.importPlaywright] 默认动态 import playwright-core
 * @param {()=>string|null} [opts.resolveExecutable]
 */
export function createShadowManager({
  log = noop,
  importPlaywright = async () => import('playwright-core'),
  resolveExecutable = () => resolveChromiumExecutable(),
  maxConcurrent = 4,
} = {}) {
  /** sid -> { browser, page, url, launching, dead } */
  const entries = new Map()
  let disabled = false
  let disposed = false
  let chromiumPromise = null

  async function getChromium() {
    if (!chromiumPromise) {
      chromiumPromise = (async () => {
        const mod = await importPlaywright()
        const chromium = mod && (mod.chromium || (mod.default && mod.default.chromium))
        if (!chromium || typeof chromium.launch !== 'function') throw new Error('playwright-core 未导出 chromium')
        return chromium
      })().catch((error) => {
        disabled = true
        log(`[shadow] 无头浏览器不可用，影子显示器禁用（工具退回离线渲染）：${error.message}`)
        return null
      })
    }
    return chromiumPromise
  }

  async function closeEntry(sid) {
    const entry = entries.get(sid)
    if (!entry) return
    entries.delete(sid)
    try { await entry.page?.close() } catch { /* ignore */ }
    try { await entry.browser?.close() } catch { /* ignore */ }
  }

  async function launch(sid, url) {
    const chromium = await getChromium()
    if (!chromium || disabled || disposed) return
    const executablePath = resolveExecutable()
    if (!executablePath) {
      disabled = true
      log('[shadow] 未找到 Chromium 可执行文件，影子显示器禁用（工具退回离线渲染）')
      return
    }
    let browser = null
    try {
      browser = await chromium.launch({
        headless: true,
        executablePath,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
      })
      /* 启动是异步的：await 期间可能已被 dispose / 占位被移除，此时必须自己关掉浏览器。 */
      if (disposed) { await browser.close().catch(() => {}); return }
      const page = await browser.newPage()
      if (disposed || entries.get(sid)?.launching !== true) {
        try { await page.close() } catch { /* ignore */ }
        await browser.close().catch(() => {})
        return
      }
      const target = url + (url.includes('?') ? '&' : '?') + 'shadow=1'
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 })
      if (disposed || entries.get(sid)?.launching !== true) {
        try { await page.close() } catch { /* ignore */ }
        await browser.close().catch(() => {})
        return
      }
      const entry = { browser, page, url, launching: false, dead: false, since: Date.now() }
      /* 页面崩溃/被关 → 标死，下一轮 reconcile 重建（不让影子静默失效）。 */
      page.on('close', () => { entry.dead = true })
      browser.on('disconnected', () => { entry.dead = true })
      entries.set(sid, entry)
      log(`[shadow] 影子显示器已就位：${sid}`)
    } catch (error) {
      try { await browser?.close() } catch { /* ignore */ }
      log(`[shadow] 影子显示器启动失败（${sid}）：${error.message}`)
    }
  }

  /**
   * 对账一个会话的影子状态。桥周期性调用（带上该会话的 doc 派生旗标）。
   * @param {string} sid
   * @param {string} url 该会话编辑器页基址（不含 ?shadow=1）
   * @param {{hasContent:boolean, ownerLive:boolean, ownerShadow:boolean}} flags
   */
  async function reconcile(sid, url, { hasContent, ownerLive, ownerShadow }) {
    if (disposed || disabled) return
    try {
      /* 没有稿件，或真实用户窗口在场 → 影子让位/不启动。 */
      if (!hasContent || (ownerLive && !ownerShadow)) {
        await closeEntry(sid)
        return
      }
      const entry = entries.get(sid)
      if (entry && entry.launching) return
      if (entry && !entry.dead) {
        /* 影子页活着却长时间没认领租约（引导失败/卡死）→ 超宽限重建，避免静默失效。
         * 真实窗口在场或影子已正常认领时不会进这里。 */
        const stuck = hasContent && !ownerLive && !ownerShadow && entry.since && (Date.now() - entry.since > 45000)
        if (!stuck) return /* 已在渲染 */
        await closeEntry(sid)
      } else if (entry) {
        await closeEntry(sid) /* 崩了 → 重建 */
      }
      /* 资源闸：并发影子上限，避免多会话场景拉起过多 Chromium。 */
      const realCount = [...entries.values()].filter((e) => !e.launching).length
      if (!entries.has(sid) && realCount >= maxConcurrent) return
      const placeholder = { launching: true }
      entries.set(sid, placeholder)
      try {
        await launch(sid, url)
      } finally {
        if (entries.get(sid) === placeholder) entries.delete(sid)
      }
    } catch (error) {
      log(`[shadow] reconcile 异常（${sid}）：${error.message}`)
    }
  }

  async function dispose() {
    disposed = true
    for (const sid of [...entries.keys()]) await closeEntry(sid)
  }

  function state() {
    return {
      disabled,
      disposed,
      sessions: [...entries.entries()].map(([sid, e]) => ({ sid, launching: !!e.launching, dead: !!e.dead })),
    }
  }

  return { reconcile, dispose, state }
}
