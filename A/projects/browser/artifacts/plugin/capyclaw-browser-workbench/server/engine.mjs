/**
 * 浏览器引擎控制器：Playwright 持久化上下文 + ref 快照交互。
 *
 * 设计口径（借鉴 Playwright MCP / dsh-playwright-browser，能力自建）：
 *   - 懒启动：第一次导航才拉起浏览器；探测链 playwright chromium 缓存
 *     → msedge → chrome，全失败给结构化错误与安装提示。
 *   - 有头默认（headless:false）：看得见它在互联网上点击/打字；
 *     登录态持久化（userDataDir 落 hostDir/profile，跨重启保留 cookie）。
 *   - snapshot + ref：快照是「可交互元素 + 结构节点」的缩进文本树，每个
 *     元素带 ref=eN；动作引用 ref，不猜 CSS 选择器；ref 过期报
 *     STALE_SNAPSHOT，重新 browser_snapshot 即可。
 *   - 动作串行化：浏览器单线程语义，所有动作走互斥队列。
 *   - 安全默认：仅 http(s)、拒绝带凭据 URL、browser_evaluate 默认关闭
 *     （allowEvaluate 开启），页面内容视为不可信数据。
 *
 * 本模块只依赖 playwright 与 node 内置模块，可独立单测（纯函数）与注入测试。
 */
import fs from 'node:fs'
import path from 'node:path'

/* --------------------------------------------------------------------------
 * 配置解析（纯函数，可单测）
 * ------------------------------------------------------------------------ */

export const ENGINE_CONFIG_DEFAULTS = Object.freeze({
  headless: false,
  allowEvaluate: false,
  channel: '',
  executablePath: '',
  navigationTimeoutMs: 30000,
  actionTimeoutMs: 15000,
  maxSnapshotChars: 40000,
  viewportWidth: 1280,
  viewportHeight: 800,
  /* 实时画面（工作台 /api/live）的 JPEG 质量：帧要走 SSE，压太小看不清，压太大
     又会被 loopback 带宽和前端解码拖慢；60 是 1280×800 下肉眼无损的实用点。 */
  screencastQuality: 60,
})

const ENV_FIELDS = [
  ['DSH_BROWSER_HEADLESS', 'headless', 'boolean'],
  ['DSH_BROWSER_ALLOW_EVALUATE', 'allowEvaluate', 'boolean'],
  ['DSH_BROWSER_CHANNEL', 'channel', 'string'],
  ['DSH_BROWSER_EXECUTABLE_PATH', 'executablePath', 'string'],
  ['DSH_BROWSER_NAV_TIMEOUT_MS', 'navigationTimeoutMs', 'number'],
  ['DSH_BROWSER_ACTION_TIMEOUT_MS', 'actionTimeoutMs', 'number'],
  ['DSH_BROWSER_MAX_SNAPSHOT_CHARS', 'maxSnapshotChars', 'number'],
  ['DSH_BROWSER_VIEWPORT_W', 'viewportWidth', 'number'],
  ['DSH_BROWSER_VIEWPORT_H', 'viewportHeight', 'number'],
  ['DSH_BROWSER_SCREENCAST_QUALITY', 'screencastQuality', 'number'],
]

/** 环境变量 + 显式覆盖 → 引擎配置（默认值兜底）。 */
export function resolveEngineConfig(env = process.env, overrides = {}) {
  const cfg = { ...ENGINE_CONFIG_DEFAULTS }
  for (const [key, field, type] of ENV_FIELDS) {
    const raw = env[key]
    if (raw === undefined || raw === '') continue
    if (type === 'boolean') cfg[field] = /^(1|true|yes)$/i.test(String(raw))
    else if (type === 'number') {
      const num = Number(raw)
      if (Number.isFinite(num) && num > 0) cfg[field] = Math.floor(num)
    } else cfg[field] = String(raw)
  }
  for (const [field, value] of Object.entries(overrides || {})) {
    if (value === undefined || value === null || value === '') continue
    cfg[field] = value
  }
  return cfg
}

/* --------------------------------------------------------------------------
 * URL 安全校验（纯函数，可单测）
 * ------------------------------------------------------------------------ */

function urlError(code, message, hint) {
  return Object.assign(new Error(message), { code, hint })
}

/** 仅 http(s)、拒绝内嵌凭据；其余协议一律拒绝（file:/javascript:/data: 等）。 */
export function assertSafeUrl(raw) {
  let parsed
  try {
    parsed = new URL(String(raw))
  } catch {
    throw urlError('URL_INVALID', `不是合法 URL: ${String(raw).slice(0, 200)}`, '提供完整地址，如 https://example.com/path')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw urlError('URL_SCHEME_DENIED',
      `仅支持 http/https，收到 ${parsed.protocol}`,
      '浏览器工具只访问网页；本地文件与其他协议被拒绝。')
  }
  if (parsed.username || parsed.password) {
    throw urlError('URL_CREDENTIALS_DENIED',
      'URL 内嵌了用户名/密码，已拒绝',
      '凭据不要放进 URL；先打开登录页，再用 browser_fill 填表登录。')
  }
  return parsed.href
}

/* --------------------------------------------------------------------------
 * 页内快照脚本（在浏览器里执行；自包含，不引用外部标识符）
 * ------------------------------------------------------------------------ */

/**
 * 收集可交互元素 + 结构节点（标题/图片），返回扁平条目 + 缩进文本行。
 * 只走主框架（iframe/shadow DOM 不入快照，README 如实标注）。
 */
function pageSnapshotFunction() {
  const INTERACTIVE = 'a, button, input, select, textarea, summary, [role], [contenteditable="true"], [onclick], [tabindex]'
  const skipHidden = (el, style) => el.getClientRects().length === 0
    || style.visibility === 'hidden' || style.display === 'none'
    || el.getAttribute('aria-hidden') === 'true'

  function implicitRole(el) {
    const tag = el.tagName.toLowerCase()
    if (tag === 'a') return 'link'
    if (tag === 'button' || tag === 'summary') return 'button'
    if (tag === 'select') return 'combobox'
    if (tag === 'textarea' || el.isContentEditable) return 'textbox'
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase()
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button'
      return 'textbox'
    }
    if (/^h[1-6]$/.test(tag)) return 'heading'
    if (tag === 'img') return 'img'
    if (tag === 'form') return 'form'
    return 'generic'
  }

  function nameOf(el) {
    const aria = el.getAttribute('aria-label') || el.getAttribute('title')
    if (aria) return aria.trim()
    if (el.id) {
      const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`)
      if (label && label.textContent.trim()) return label.textContent.trim().slice(0, 80)
    }
    const closest = el.closest('label')
    if (closest && closest.textContent.trim()) return closest.textContent.trim().slice(0, 80)
    const alt = el.getAttribute('alt')
    if (alt) return alt.trim().slice(0, 80)
    const placeholder = el.getAttribute('placeholder')
    if (placeholder) return placeholder.trim().slice(0, 80)
    const text = (el.innerText || el.textContent || '').trim()
    if (text) return text.replace(/\s+/g, ' ').slice(0, 80)
    if (el.tagName.toLowerCase() === 'select') {
      const opt = el.selectedOptions && el.selectedOptions[0]
      if (opt) return (opt.textContent || '').trim().slice(0, 80)
    }
    return ''
  }

  function valueOf(el, role) {
    const tag = el.tagName.toLowerCase()
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase()
      if (type === 'password') return '••••'
      if (type === 'checkbox' || type === 'radio') return el.checked ? '[checked]' : ''
      const value = el.value
      return value ? `"${String(value).slice(0, 60)}"` : ''
    }
    if (tag === 'select') {
      const opt = el.selectedOptions && el.selectedOptions[0]
      return opt ? `"${(opt.textContent || opt.value || '').trim().slice(0, 60)}"` : ''
    }
    if (role === 'textbox' && !el.isContentEditable) {
      const value = el.value
      return value ? `"${String(value).slice(0, 60)}"` : ''
    }
    return ''
  }

  function cssPath(el) {
    const unique = (sel) => { try { return document.querySelectorAll(sel).length === 1 } catch { return false } }
    if (el.id) {
      const byId = `#${CSS.escape(el.id)}`
      if (unique(byId)) return byId
    }
    for (const attr of ['data-testid', 'data-test', 'data-qa']) {
      const val = el.getAttribute(attr)
      if (val) {
        const byAttr = `[${attr}="${val.replace(/"/g, '\\"')}"]`
        if (unique(byAttr)) return byAttr
      }
    }
    const parts = []
    let cur = el
    let depth = 0
    while (cur && cur !== document.body && cur !== document.documentElement && depth < 16) {
      let part = cur.tagName.toLowerCase()
      const parent = cur.parentElement
      if (parent) {
        let same = 0
        let idx = 0
        for (const child of parent.children) {
          if (child.tagName === cur.tagName) {
            same += 1
            if (child === cur) idx = same
          }
        }
        if (same > 1) part += `:nth-of-type(${idx})`
      }
      parts.unshift(part)
      if (parts.length >= 2 && unique(parts.join(' > '))) break
      cur = cur.parentElement
      depth += 1
    }
    return parts.join(' > ')
  }

  const entries = []
  const lines = []
  let ref = 0
  const nodes = document.querySelectorAll(`${INTERACTIVE}, h1, h2, h3, h4, h5, h6, img`)
  const bodyDepth = (() => { let d = 0; let n = document.body; while (n && n.parentElement) { d += 1; n = n.parentElement } return d })()
  for (const el of nodes) {
    const style = window.getComputedStyle(el)
    if (skipHidden(el, style)) continue
    const tag = el.tagName.toLowerCase()
    if (tag === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') continue
    if (tag === 'img' && !el.getAttribute('alt')) continue
    const role = el.getAttribute('role') || implicitRole(el)
    if (role === 'generic' || role === 'presentation' || role === 'none') continue
    ref += 1
    const name = nameOf(el)
    const value = valueOf(el, role)
    let node = el.parentElement
    let depth = 0
    while (node && node !== document.body) { depth += 1; node = node.parentElement }
    const id = `e${ref}`
    entries.push({ ref: id, role, name, css: cssPath(el), tag, depth: Math.max(depth - bodyDepth + 1, 1) })
    const label = `${role}${name ? ` "${name}"` : ''}${value ? ` ${value}` : ''}`
    lines.push(`${'  '.repeat(Math.max(depth - bodyDepth + 1, 0))}- ${label} [ref=${id}]`)
  }
  return {
    url: location.href,
    title: document.title || '',
    lines,
    entries,
    total: entries.length,
  }
}

/* --------------------------------------------------------------------------
 * 引擎本体
 * ------------------------------------------------------------------------ */

function engineError(code, message, hint) {
  return Object.assign(new Error(message), { code, hint: hint || '' })
}

/** Playwright 的导航超时：name=TimeoutError 或消息里带 'Timeout ... exceeded'。 */
function isNavigationTimeout(error) {
  if (!error) return false
  if (error.name === 'TimeoutError') return true
  return /Timeout\s+\d+ms\s+exceeded/i.test(String(error.message || ''))
}

/** 给任何 await 加个上限：渲染进程卡死时 page.evaluate 可能永远不返回。 */
function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(engineError('TIMEOUT', `${label}超过 ${ms}ms 未返回`,
        '页面可能卡死；可先 browser_screenshot 确认，必要时 browser_close 重置（登录态保留）。'))
    }, ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** 读引擎偏好（目前只有 headless）：工作台切过一次就记住，重启后不用再点。 */
export function readEnginePrefs(hostDir) {
  if (!hostDir) return {}
  try {
    const data = JSON.parse(fs.readFileSync(path.join(hostDir, 'engine.json'), 'utf8'))
    return data && typeof data === 'object' ? data : {}
  } catch { return {} }
}

const ACTION_LOG_LIMIT = 50

/**
 * @param {object} options
 * @param {string} options.hostDir       宿主数据目录（profile/ 与 screenshots/ 落这里）
 * @param {object} [options.config]      resolveEngineConfig 的产物（默认再解析一次环境变量）
 * @param {object} [options.playwright]  注入的 playwright 模块（测试用；缺省动态 import）
 */
export async function createBrowserEngine({ hostDir, config, playwright } = {}) {
  if (!hostDir) throw new Error('createBrowserEngine: 缺少 hostDir')
  const cfg = config || resolveEngineConfig()
  const pw = playwright || await import('playwright')

  const profileDir = path.join(hostDir, 'profile')
  const screenshotsDir = path.join(hostDir, 'screenshots')
  const prefsFile = path.join(hostDir, 'engine.json')
  fs.mkdirSync(profileDir, { recursive: true })
  fs.mkdirSync(screenshotsDir, { recursive: true })

  /* ---- 运行态 ---- */
  let context = null
  let launching = null
  let channelUsed = ''
  let activeTabId = null
  let tabCounter = 0
  const tabs = new Map()          // id → page
  const tabIds = new Map()        // page → id
  const refRegistries = new Map() // tabId → Map(ref → entry)
  const snapshotChars = new Map() // tabId → 最后一次快照字符数
  const counters = { actions: 0, errors: 0, snapshots: 0, inputs: 0 }
  const actionLog = []

  /* ---- 实时画面（CDP screencast）----
   * 订阅者存在时才向当前活动页拉帧；没人看就停（screencast 开着会一直占带宽）。
   * 帧不落盘、不进日志，纯前端观感通道。 */
  const frameSubs = new Set()
  let caster = null        // { page, tabId, session }
  let castTimer = null
  let castBusy = false

  /* ---- 动作互斥（浏览器单线程语义） ---- */
  let chain = Promise.resolve()
  function enqueue(task) {
    const run = chain.then(task, task)
    chain = run.then(() => {}, () => {})
    return run
  }

  function logAction(tool, detail, ms, ok, error) {
    actionLog.unshift({ tool, detail, ms: Math.round(ms), ok, error: error ? String(error.message || error).slice(0, 160) : '', at: new Date().toISOString() })
    if (actionLog.length > ACTION_LOG_LIMIT) actionLog.length = ACTION_LOG_LIMIT
  }

  async function track(tool, detail, task) {
    const started = Date.now()
    counters.actions += 1
    try {
      const out = await task()
      logAction(tool, detail, Date.now() - started, true)
      return out
    } catch (error) {
      counters.errors += 1
      logAction(tool, detail, Date.now() - started, false, error)
      throw error
    }
  }

  /* ---- 懒启动与探测链 ---- */
  function registerPage(page) {
    if (tabIds.has(page)) return tabIds.get(page)
    tabCounter += 1
    const id = `T${tabCounter}`
    tabs.set(id, page)
    tabIds.set(page, id)
    refRegistries.set(id, new Map())
    page.on('close', () => {
      tabs.delete(id)
      tabIds.delete(page)
      refRegistries.delete(id)
      snapshotChars.delete(id)
      if (activeTabId === id) {
        const rest = [...tabs.keys()]
        activeTabId = rest.length ? rest[rest.length - 1] : null
      }
    })
    return id
  }

  async function launch() {
    if (context) return context
    if (launching) return launching
    launching = (async () => {
      const attempts = []
      const candidates = []
      if (cfg.executablePath) candidates.push({ label: `executablePath(${cfg.executablePath})`, options: { executablePath: cfg.executablePath } })
      if (cfg.channel) candidates.push({ label: `channel:${cfg.channel}`, options: { channel: cfg.channel } })
      candidates.push({ label: 'chromium', options: {} })
      if (process.platform === 'win32') {
        candidates.push({ label: 'channel:msedge', options: { channel: 'msedge' } })
        candidates.push({ label: 'channel:chrome', options: { channel: 'chrome' } })
      } else {
        candidates.push({ label: 'channel:chrome', options: { channel: 'chrome' } })
        candidates.push({ label: 'channel:msedge', options: { channel: 'msedge' } })
      }
      const seen = new Set()
      for (const candidate of candidates) {
        const key = candidate.label
        if (seen.has(key)) continue
        seen.add(key)
        try {
          const ctx = await pw.chromium.launchPersistentContext(profileDir, {
            headless: cfg.headless,
            viewport: { width: cfg.viewportWidth, height: cfg.viewportHeight },
            ...candidate.options,
          })
          context = ctx
          channelUsed = candidate.label
          for (const page of ctx.pages()) registerPage(page)
          ctx.on('page', (page) => { registerPage(page); activeTabId = tabIds.get(page) })
          if (!activeTabId && tabs.size) activeTabId = [...tabs.keys()][0]
          return ctx
        } catch (error) {
          attempts.push(`${candidate.label}: ${String(error && error.message || error).split('\n')[0].slice(0, 200)}`)
        }
      }
      throw engineError('ENGINE_LAUNCH_FAILED',
        `浏览器启动失败（已尝试 ${attempts.length} 种方式）`,
        `安装 Playwright Chromium（npx playwright install chromium）或系统 Chrome/Edge 后重试。尝试明细：${attempts.join('；')}`)
    })()
    try {
      return await launching
    } finally {
      launching = null
    }
  }

  async function ensureTab(tabId) {
    await launch()
    let id = tabId || activeTabId
    if (id && !tabs.has(id)) {
      throw engineError('TAB_UNKNOWN', `标签页 ${id} 不存在`, '用 browser_tabs(action=list) 查看现有标签页。')
    }
    if (!id) {
      const page = await context.newPage()
      id = registerPage(page)
      activeTabId = id
    }
    if (!activeTabId) activeTabId = id
    return { id, page: tabs.get(id) }
  }

  /* ---- 快照 ---- */
  /**
   * 动作后落定：Playwright 的 click/press 只等到导航「提交」，不等新文档 DOM 就绪，
   * 立刻 evaluate 会拍到空页（真实站点上很常见）。这里补一次 domcontentloaded
   * 等待 + 极短渲染让位，拿不到就按当前状态拍（不阻塞超时站点）。
   */
  async function settle(page) {
    try {
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 })
    } catch { /* 未发生导航 / 站点慢：继续拍当前状态 */ }
    try {
      await page.waitForTimeout(80)
    } catch { /* 页面已关闭 */ }
  }

  async function takeSnapshot(page, tabId) {
    const raw = await withTimeout(page.evaluate(pageSnapshotFunction), 8000, '页面快照')
    counters.snapshots += 1
    const registry = new Map()
    for (const entry of raw.entries) registry.set(entry.ref, entry)
    refRegistries.set(tabId, registry)
    let text = raw.lines.join('\n')
    let truncated = false
    if (text.length > cfg.maxSnapshotChars) {
      truncated = true
      text = text.slice(0, cfg.maxSnapshotChars) + `\n…（已截断：完整快照 ${raw.lines.join('\n').length} 字符；已列出的 ref 仍可使用）`
    }
    snapshotChars.set(tabId, text.length)
    return {
      url: raw.url,
      title: raw.title,
      elements: raw.total,
      truncated,
      text,
    }
  }

  /* ---- 观察：空白快照多半是「还没画完」 ---- */
  async function waitForQuiet(page, budgetMs) {
    try {
      await page.waitForLoadState('networkidle', { timeout: budgetMs })
    } catch { /* 有长轮询的站点永远不 idle：按预算到点就走 */ }
    try {
      await page.waitForTimeout(120)
    } catch { /* 页面已关闭 */ }
  }

  /**
   * 拍快照的兜底：SPA 首屏常见「domcontentloaded 已到、组件还没挂载」，
   * 这时拍出来是一张接近空白的树，模型只能干等再拍一次（盲等就是这么来的）。
   * 只在树非常薄时多给一个短窗口，正常页面零额外成本。
   */
  async function observe(page, tabId) {
    const snapshot = await takeSnapshot(page, tabId)
    if (snapshot.elements >= 3) return snapshot
    /* 空页几乎一定是还没渲染：给一个短窗口再拍一次。
       只有 1–2 个元素的页面可能本来就薄，那就只在文档还没 load 完时才等。 */
    let readyState = 'complete'
    try { readyState = await withTimeout(page.evaluate(() => document.readyState), 2000, '读取页面状态') } catch { /* 页面已关闭或卡死 */ }
    if (snapshot.elements > 0 && readyState === 'complete') return snapshot
    await waitForQuiet(page, snapshot.elements === 0 ? 1500 : 800)
    const second = await takeSnapshot(page, tabId)
    return second.elements >= snapshot.elements ? second : snapshot
  }

  /* ---- 批量动作 ---- */
  /**
   * 下拉选择：先读一遍 option 再精确选中。
   * 直接用 selectOption({value}) 选不中时 Playwright 会一直等到 actionTimeout（15 s）才报错，
   * 值/文本两种写法各试一次就是 30 s——这里先把候选读出来，匹配不上立刻给可用选项。
   */
  async function chooseOption(page, tabId, ref, value) {
    const { locator, entry } = await locatorFor(page, tabId, ref)
    const wanted = String(value ?? '')
    const options = await locator.evaluate((el) => (el.tagName === 'SELECT'
      ? Array.from(el.options).map((o) => ({ value: o.value, label: (o.textContent || '').trim() }))
      : []))
    if (!options.length) {
      throw engineError('ARG_INVALID', `ref=${ref}（${entry.role}）不是 <select>`, '下拉选择只对 select 元素有效。')
    }
    const matched = options.find((o) => o.value === wanted)
      || options.find((o) => o.label === wanted)
      || options.find((o) => o.label.includes(wanted))
    if (!matched) {
      throw engineError('ARG_INVALID',
        `下拉里没有选项「${wanted}」`,
        `可用选项：${options.map((o) => o.label || o.value).slice(0, 12).join(' / ')}`)
    }
    await locator.selectOption(matched.value, { timeout: cfg.actionTimeoutMs })
    return { applied: matched.label || matched.value, entry }
  }

  /**
   * 单步执行：只做动作、不拍快照。
   * 批量的意义就在于「一次往返做多件事」，中途拍快照会把 ref 重新编号，
   * 反而让同一批后面那些 ref 失效。
   */
  async function runStep(page, tabId, op, step) {
    switch (op) {
      case 'click': {
        const { locator } = await locatorForTarget(page, tabId, { ref: step.ref, selector: step.selector, text: step.text })
        await locator.click({ timeout: cfg.actionTimeoutMs })
        return
      }
      case 'fill': {
        const { locator } = await locatorForTarget(page, tabId, { ref: step.ref, selector: step.selector })
        await locator.fill(String(step.text ?? ''), { timeout: cfg.actionTimeoutMs })
        if (step.submit) await locator.press('Enter', { timeout: cfg.actionTimeoutMs })
        return
      }
      case 'press': {
        if (step.ref || step.selector) {
          const { locator } = await locatorForTarget(page, tabId, { ref: step.ref, selector: step.selector })
          await locator.press(String(step.key || 'Enter'), { timeout: cfg.actionTimeoutMs })
        } else {
          await page.keyboard.press(String(step.key || 'Enter'))
        }
        return
      }
      case 'select': {
        await chooseOption(page, tabId, step.ref, step.value)
        return
      }
      case 'drag': {
        await dragBetween(page, tabId, step)
        return
      }
      case 'scroll': {
        const delta = step.direction === 'up' ? -Number(step.amount || 600) : Number(step.amount || 600)
        await page.evaluate((dy) => window.scrollBy(0, dy), delta)
        return
      }
      case 'wait': {
        if (step.selector) {
          await page.waitForSelector(String(step.selector), { timeout: Math.min(Number(step.ms) || cfg.actionTimeoutMs, cfg.actionTimeoutMs) })
        } else {
          await page.waitForTimeout(Math.min(Number(step.ms) || 300, 30000))
        }
        return
      }
      default:
        throw engineError('ARG_INVALID', `不支持的 op: ${op || '(空)'}`, '可用：click / fill / press / select / drag / scroll / wait')
    }
  }

  /* ---- ref 解析 ---- */
  function resolveRef(tabId, ref) {
    const registry = refRegistries.get(tabId)
    const entry = registry && registry.get(String(ref))
    if (!entry) {
      throw engineError('STALE_SNAPSHOT',
        `ref=${ref} 不在当前标签页最近的快照里`,
        '页面可能已变化或引用了别的标签页；先 browser_snapshot 重新观察，再用新 ref。')
    }
    return entry
  }

  async function locatorFor(page, tabId, ref) {
    const entry = resolveRef(tabId, ref)
    const locator = page.locator(entry.css)
    const count = await locator.count()
    if (count !== 1) {
      throw engineError('STALE_SNAPSHOT',
        `ref=${ref}（${entry.role}${entry.name ? ` "${entry.name}"` : ''}）定位到 ${count} 个元素`,
        '快照已过期；重新 browser_snapshot 后用新 ref。')
    }
    return { locator, entry }
  }

  /**
   * 目标定位：优先 ref；快照里没有的（无 role 的 div 按钮、滑块手柄）用 selector 或文本兜底。
   * 文本兜底按「按钮 → 链接 → 精确文本 → 含该文本」的顺序找第一个可见元素。
   */
  async function locatorForTarget(page, tabId, { ref, selector, text } = {}) {
    if (ref) return locatorFor(page, tabId, ref)
    if (selector) {
      const locator = page.locator(String(selector))
      const count = await locator.count()
      if (!count) {
        throw engineError('TARGET_NOT_FOUND', `选择器没有匹配到元素：${selector}`, '检查 CSS 选择器，或先用 browser_snapshot 看页面结构。')
      }
      return { locator: locator.first(), entry: { role: '元素', name: String(selector) } }
    }
    if (text) {
      const wanted = String(text).trim()
      const candidates = [
        page.getByRole('button', { name: wanted, exact: true }),
        page.getByRole('link', { name: wanted, exact: true }),
        page.getByText(wanted, { exact: true }),
        page.getByText(wanted),
      ]
      for (const candidate of candidates) {
        const count = await candidate.count()
        for (let i = 0; i < count; i += 1) {
          const one = candidate.nth(i)
          if (await one.isVisible().catch(() => false)) {
            return { locator: one, entry: { role: 'text', name: wanted } }
          }
        }
      }
      throw engineError('TARGET_NOT_FOUND', `页面上没找到可见的「${wanted}」`,
        '确认文案是否一致（可先 browser_snapshot 看），或改用 selector 精确定位。')
    }
    throw engineError('ARG_INVALID', '缺少目标：ref / selector / text 至少给一个',
      'ref 来自快照；快照里没有的元素用 selector 或 text。')
  }

  /* ---- 拖拽（滑块验证、拖放排序） ---- */
  async function dragBetween(page, tabId, target) {
    const from = await locatorForTarget(page, tabId, target)
    const box = await from.locator.boundingBox()
    if (!box) {
      throw engineError('TARGET_NOT_FOUND', '起点元素不可见，无法拖拽', '先 browser_scroll 把它滚到视口内，或截图确认。')
    }
    const sx = box.x + box.width / 2
    const sy = box.y + box.height / 2
    let tx = sx + Number(target.dx || 0)
    let ty = sy + Number(target.dy || 0)
    if (target.toRef || target.toSelector || target.toText) {
      const to = await locatorForTarget(page, tabId, { ref: target.toRef, selector: target.toSelector, text: target.toText })
      const toBox = await to.locator.boundingBox()
      if (!toBox) throw engineError('TARGET_NOT_FOUND', '终点元素不可见，无法拖拽', '改用 dx/dy 相对位移，或先滚动到位。')
      tx = toBox.x + toBox.width / 2
      ty = toBox.y + toBox.height / 2
    }
    if (Math.round(tx) === Math.round(sx) && Math.round(ty) === Math.round(sy)) {
      throw engineError('ARG_INVALID', '拖拽需要一个去处：给 toRef/toSelector/toText，或 dx/dy',
        '滑块通常给 dx（如 300），拖放排序用 toRef。')
    }
    const moveSteps = Math.max(1, Math.min(Number(target.steps) || 24, 80))
    await from.locator.hover({ timeout: cfg.actionTimeoutMs })
    await page.mouse.down()
    try {
      /* 分步移动：滑块类风控看的是轨迹，一步到位的位移经常被判成机器 */
      await page.mouse.move(tx, ty, { steps: moveSteps })
      await page.waitForTimeout(60)
    } finally {
      await page.mouse.up()
    }
    return {
      from: from.entry.name || from.entry.role,
      to: `${Math.round(tx)},${Math.round(ty)}`,
      distance: Math.round(Math.hypot(tx - sx, ty - sy)),
    }
  }

  /* ---- 实时画面：CDP screencast ----
   * 侧栏里的「浏览器」不是把 OS 窗口搬进来（做不到），而是把当前活动页的帧推过去：
   * Page.startScreencast → JPEG 帧 → SSE；鼠标/键盘再从侧栏回放成真实输入。
   * 帧只在有人订阅时拉，没人看立刻停，避免后台白烧 CPU。 */

  function broadcastFrame(frame) {
    for (const sub of [...frameSubs]) {
      try {
        sub(frame)
      } catch { /* 单个订阅者写失败（客户端已断开）不影响其他人 */ }
    }
  }

  async function stopCast() {
    const current = caster
    if (!current) return
    caster = null
    try { current.session.removeAllListeners?.('Page.screencastFrame') } catch { /* 已 detach */ }
    try { await current.session.send('Page.stopScreencast') } catch { /* 页面已关闭 */ }
    try { await current.session.detach() } catch { /* 已断开 */ }
  }

  async function attachCast() {
    if (castBusy) return
    castBusy = true
    try {
      if (!frameSubs.size) { await stopCast(); return }
      if (!context) { await stopCast(); return }
      const page = activeTabId ? tabs.get(activeTabId) : null
      if (!page) { await stopCast(); return }
      if (caster && caster.page === page) return
      await stopCast()
      const session = await context.newCDPSession(page)
      const tabId = activeTabId
      caster = { page, tabId, session }
      session.on('Page.screencastFrame', (event) => {
        if (!caster || caster.session !== session || !frameSubs.size) return
        /* 先 ack 再广播：ack 是「可以给下一帧了」的背压阀，晚 ack 会直接掉帧率。 */
        session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {})
        broadcastFrame({
          tab: tabId,
          data: event.data,
          width: Number(event.metadata?.deviceWidth) || cfg.viewportWidth,
          height: Number(event.metadata?.deviceHeight) || cfg.viewportHeight,
        })
      })
      page.once('close', () => {
        if (caster && caster.session === session) stopCast().catch(() => {})
      })
      await session.send('Page.startScreencast', {
        format: 'jpeg',
        quality: Math.max(10, Math.min(Number(cfg.screencastQuality) || 60, 95)),
        maxWidth: cfg.viewportWidth,
        maxHeight: cfg.viewportHeight,
        everyNthFrame: 1,
      })
    } catch {
      /* 页面正在导航 / 已关闭 / context 刚被 close：下一轮再挂，不报错 */
      caster = null
    } finally {
      castBusy = false
    }
  }

  /**
   * 订阅当前活动页的实时帧。返回取消订阅函数。
   * 切标签页（activeTabId 变化）由轮询自动跟随，不需要订阅方处理。
   */
  function watchFrames(callback) {
    if (typeof callback !== 'function') throw engineError('ARG_INVALID', 'watchFrames 需要回调')
    frameSubs.add(callback)
    if (castTimer === null) {
      castTimer = setInterval(() => { attachCast().catch(() => {}) }, 500)
      castTimer.unref?.()
    }
    attachCast().catch(() => {})
    let active = true
    return () => {
      if (!active) return
      active = false
      frameSubs.delete(callback)
      if (frameSubs.size === 0) {
        if (castTimer !== null) { clearInterval(castTimer); castTimer = null }
        stopCast().catch(() => {})
      }
    }
  }

  /* ---- 远端输入回放 ----
   * 走独立的串行队列：真实输入必须保序（down→move→up），但不能和工具动作队列
   * 抢锁——AI 的 click 可能正在等 15s 超时，用户这时也该能点。
   * 鼠标移动是高频事件，队列积压时直接丢帧（丢 move 不丢 down/up）。 */

  let inputChain = Promise.resolve()
  let inputPending = 0

  function enqueueInput(task) {
    const run = inputChain.then(task, task)
    inputChain = run.then(() => {}, () => {})
    inputPending += 1
    return run.finally(() => { inputPending -= 1 })
  }

  const MOUSE_BUTTONS = new Set(['left', 'right', 'middle'])

  function clampNumber(value, min, max, fallback = 0) {
    const num = Number(value)
    if (!Number.isFinite(num)) return fallback
    return Math.min(max, Math.max(min, num))
  }

  function mouseButton(value) {
    const name = String(value || 'left')
    return MOUSE_BUTTONS.has(name) ? name : 'left'
  }

  async function applyPointer(page, event) {
    const x = clampNumber(event.x, 0, cfg.viewportWidth)
    const y = clampNumber(event.y, 0, cfg.viewportHeight)
    const button = mouseButton(event.button)
    const kind = String(event.kind || '')
    /* clickCount 必须给：CDP 的 mousePressed/Released 带 clickCount>=1 时
       Chromium 才会合成 click 事件；给 0 只有 mousedown/mouseup，按钮不触发。 */
    const clickCount = Math.round(clampNumber(event.clickCount, 1, 3, 1))
    if (kind === 'move') { await page.mouse.move(x, y); return }
    if (kind === 'down') { await page.mouse.move(x, y); await page.mouse.down({ button, clickCount }); return }
    if (kind === 'up') { await page.mouse.move(x, y); await page.mouse.up({ button, clickCount }); return }
    if (kind === 'click') {
      await page.mouse.click(x, y, { button, clickCount })
      return
    }
    if (kind === 'wheel') {
      await page.mouse.move(x, y)
      await page.mouse.wheel(clampNumber(event.deltaX, -4000, 4000), clampNumber(event.deltaY, -4000, 4000))
      return
    }
    throw engineError('ARG_INVALID', `pointer 不支持 ${kind}`, '可用：move / down / up / click / wheel')
  }

  /** 可打印 ASCII 走真实按键（页面能收到 keydown/keypress），其余（中文、emoji）走 insertText。 */
  async function applyText(page, text) {
    const value = String(text ?? '')
    if (!value) return
    if (/^[\x20-\x7e]+$/.test(value)) await page.keyboard.type(value)
    else await page.keyboard.insertText(value)
  }

  async function applyKey(page, event) {
    const kind = String(event.kind || '')
    if (kind === 'text') { await applyText(page, event.text); return }
    const key = String(event.key || '')
    if (!key) throw engineError('ARG_INVALID', 'key 不能为空', '传 Enter / Tab / Backspace / ArrowLeft / a 这类键名。')
    if (kind === 'down') { await page.keyboard.down(key); return }
    if (kind === 'up') { await page.keyboard.up(key); return }
    if (kind === 'press') { await page.keyboard.press(key); return }
    throw engineError('ARG_INVALID', `key 不支持 ${kind}`, '可用：press / down / up / text')
  }

  /** 关掉浏览器并释放所有帧订阅相关的状态（切换无头模式也走这里）。 */
  async function shutdown() {
    await stopCast()
    if (!context) return false
    const ctx = context
    context = null
    activeTabId = null
    try {
      await ctx.close()
    } catch { /* 浏览器已退出时忽略 */ }
    return true
  }

  /* ---- 公开 API ---- */
  const engine = {
    config: cfg,
    profileDir,
    screenshotsDir,

    /** 结构化状态（health/metrics/工具共用；不触发浏览器启动）。 */
    status() {
      const tabList = [...tabs.entries()].map(([id, page]) => {
        let url = ''
        try { url = page.url() || '' } catch { /* 已关闭 */ }
        return { id, url, active: id === activeTabId }
      })
      return {
        running: !!context,
        launching: !!launching,
        headless: cfg.headless,
        channel: channelUsed,
        tabs: tabList,
        activeTab: activeTabId,
        viewport: { width: cfg.viewportWidth, height: cfg.viewportHeight },
        counters: { ...counters },
        watching: frameSubs.size,
        evaluateEnabled: !!cfg.allowEvaluate,
      }
    },

    actionLog() {
      return actionLog.slice()
    },

    /* ---- 侧栏实时画面与远端输入（工作台 /api/live、/api/input 用） ---- */

    /** 订阅活动页实时帧；返回取消订阅函数。没订阅者时不会拉帧。 */
    watchFrames,

    /**
     * 回放一次真实输入（鼠标/滚轮/键盘）。
     * pointer: { kind: move|down|up|click|wheel, x, y, button?, deltaX?, deltaY?, clickCount? }
     * key:     { kind: press|down|up|text, key?, text? }
     */
    async input(event = {}) {
      const type = String(event?.type || '')
      /* 鼠标移动是高频事件：队列积压时丢 move，绝不丢 down/up。 */
      if (type === 'pointer' && String(event.kind) === 'move' && inputPending > 4) return { dropped: true }
      return enqueueInput(async () => {
        if (!context) {
          throw engineError('ENGINE_NOT_RUNNING', '浏览器未启动',
            '在侧栏地址栏打开一个网址，或让 AI 调用 browser_navigate 拉起浏览器。')
        }
        const { page } = await ensureTab()
        if (type === 'pointer') await applyPointer(page, event)
        else if (type === 'key') await applyKey(page, event)
        else throw engineError('ARG_INVALID', `input 不支持 ${type}`, '可用：pointer / key')
        counters.inputs += 1
        return { ok: true }
      })
    },

    /**
     * 切换有头/无头。运行中的浏览器会被关掉（登录态持久化在 profile 里），
     * 下一次动作按新模式重启——这样侧栏里能做到「完全不弹窗」。
     */
    async setHeadless(value) {
      const want = !!value
      const changed = cfg.headless !== want
      cfg.headless = want
      /* 记住这次选择：下次 relay 重启（比如 DSH 重启）仍按这个模式。 */
      try {
        fs.writeFileSync(prefsFile, JSON.stringify({ ...readEnginePrefs(hostDir), headless: want }, null, 2))
      } catch { /* 宿主目录只读时忽略：本次运行仍然生效 */ }
      let restarted = false
      if (changed && context) {
        await enqueue(async () => { restarted = await shutdown() })
      }
      return { headless: want, restarted, changed }
    },

    async navigate({ url, tab } = {}) {
      const safe = assertSafeUrl(url)
      return enqueue(() => track('browser_navigate', safe.slice(0, 120), async () => {
        const { id, page } = await ensureTab(tab)
        activeTabId = id
        /* 超时不等于失败：常见于慢站/被拦的探测域名，此时页面往往已经有可交互内容。
           软失败：拍一张当前快照一并返回，让模型能继续动作，而不是拿一个空错误重来。 */
        let timedOut = false
        try {
          await page.goto(safe, { timeout: cfg.navigationTimeoutMs, waitUntil: 'domcontentloaded' })
        } catch (error) {
          if (!isNavigationTimeout(error)) throw error
          timedOut = true
          await settle(page)
        }
        const snapshot = await observe(page, id)
        return {
          tab: id,
          url: page.url(),
          title: snapshot.title,
          snapshot,
          timedOut,
          timeoutMs: cfg.navigationTimeoutMs,
        }
      }))
    },

    async snapshot({ tab } = {}) {
      return enqueue(() => track('browser_snapshot', tab ? `tab=${tab}` : 'active', async () => {
        const { id, page } = await ensureTab(tab)
        const snapshot = await observe(page, id)
        return { tab: id, ...snapshot }
      }))
    },

    async click({ ref, selector, text, tab } = {}) {
      const detail = ref ? `ref=${ref}` : selector ? `sel=${String(selector).slice(0, 60)}` : `text=${String(text || '').slice(0, 40)}`
      return enqueue(() => track('browser_click', detail, async () => {
        const { id, page } = await ensureTab(tab)
        const { locator, entry } = await locatorForTarget(page, id, { ref, selector, text })
        await locator.click({ timeout: cfg.actionTimeoutMs })
        await settle(page)
        const snapshot = await observe(page, id)
        return { clicked: `${entry.role}${entry.name ? ` "${entry.name}"` : ''}`, tab: id, snapshot }
      }))
    },

    /** 拖拽：滑块验证、拖放排序。起点/终点都支持 ref / selector / text，也支持 dx/dy 相对位移。 */
    async drag({ ref, selector, text, toRef, toSelector, toText, dx, dy, steps, tab } = {}) {
      const detail = ref ? `ref=${ref}` : selector ? `sel=${String(selector).slice(0, 50)}` : `text=${String(text || '').slice(0, 30)}`
      return enqueue(() => track('browser_drag', detail, async () => {
        const { id, page } = await ensureTab(tab)
        const moved = await dragBetween(page, id, { ref, selector, text, toRef, toSelector, toText, dx, dy, steps })
        await settle(page)
        const snapshot = await observe(page, id)
        return { tab: id, moved, snapshot }
      }))
    },

    async fill({ ref, text, submit = false, tab } = {}) {
      return enqueue(() => track('browser_fill', `ref=${ref}`, async () => {
        const { id, page } = await ensureTab(tab)
        const { locator, entry } = await locatorFor(page, id, ref)
        await locator.fill(String(text ?? ''), { timeout: cfg.actionTimeoutMs })
        if (submit) {
          await locator.press('Enter', { timeout: cfg.actionTimeoutMs })
          await settle(page)
        }
        const snapshot = await observe(page, id)
        return { filled: `${entry.role}${entry.name ? ` "${entry.name}"` : ''}`, submit: !!submit, tab: id, snapshot }
      }))
    },

    async press({ key, ref, tab } = {}) {
      return enqueue(() => track('browser_press', `${ref ? `ref=${ref} ` : ''}${key}`, async () => {
        const { id, page } = await ensureTab(tab)
        if (ref) {
          const { locator } = await locatorFor(page, id, ref)
          await locator.press(String(key), { timeout: cfg.actionTimeoutMs })
        } else {
          await page.keyboard.press(String(key))
        }
        await settle(page)
        const snapshot = await observe(page, id)
        return { key, tab: id, snapshot }
      }))
    },

    async select({ ref, value, tab } = {}) {
      return enqueue(() => track('browser_select', `ref=${ref}`, async () => {
        const { id, page } = await ensureTab(tab)
        const { applied, entry } = await chooseOption(page, id, ref, value)
        await settle(page)
        const snapshot = await observe(page, id)
        return { selected: `${entry.name || entry.role} → ${applied}`, tab: id, snapshot }
      }))
    },

    async scroll({ direction = 'down', amount = 600, tab } = {}) {
      return enqueue(() => track('browser_scroll', `${direction} ${amount}px`, async () => {
        const { id, page } = await ensureTab(tab)
        const delta = direction === 'up' ? -Number(amount) : Number(amount)
        await page.evaluate((dy) => window.scrollBy(0, dy), delta)
        const snapshot = await observe(page, id)
        return { scrolled: `${direction} ${Math.abs(delta)}px`, tab: id, snapshot }
      }))
    },

    /**
     * 批量动作：一条消息里按顺序做完多个不跳转的动作，只回一份最终快照。
     * 每一步本来都要一次模型往返（约 2 s 固定开销），打包后只算一次。
     */
    async act({ steps = [], tab, stopOnError = true } = {}) {
      const list = Array.isArray(steps) ? steps.slice(0, 10) : []
      if (!list.length) {
        throw engineError('ARG_INVALID', 'steps 不能为空', '传 [{op:"fill",ref:"e2",text:"..."}] 这样的数组。')
      }
      return enqueue(() => track('browser_act', `${list.length} 步`, async () => {
        const { id, page } = await ensureTab(tab)
        const results = []
        let failed = -1
        for (const [index, step] of list.entries()) {
          const op = String(step?.op || '')
          try {
            await runStep(page, id, op, step)
            results.push({ index, op, ok: true })
          } catch (error) {
            failed = index
            results.push({
              index,
              op,
              ok: false,
              error: `${error?.code ? `[${error.code}] ` : ''}${error?.message || error}${error?.hint ? `｜${error.hint}` : ''}`,
            })
            if (stopOnError) break
          }
        }
        await settle(page)
        const snapshot = await observe(page, id)
        return { tab: id, results, failed, snapshot }
      }))
    },

    async wait({ ms, selector, tab } = {}) {
      return enqueue(() => track('browser_wait', ms ? `${ms}ms` : selector ? selector.slice(0, 80) : 'load', async () => {
        const { id, page } = await ensureTab(tab)
        if (selector) {
          await page.waitForSelector(String(selector), { timeout: Math.min(Number(ms) || cfg.actionTimeoutMs, cfg.actionTimeoutMs) })
        } else if (ms) {
          await page.waitForTimeout(Math.min(Number(ms), 30000))
        } else {
          await page.waitForLoadState('load', { timeout: cfg.navigationTimeoutMs })
        }
        /* 等完必拍快照：否则模型还要再调一次 browser_snapshot，白跑一轮往返。 */
        const snapshot = await observe(page, id)
        return { waited: true, tab: id, snapshot }
      }))
    },

    async history({ action = 'back', tab } = {}) {
      return enqueue(() => track('browser_history', action, async () => {
        const { id, page } = await ensureTab(tab)
        if (action === 'back') await page.goBack({ timeout: cfg.navigationTimeoutMs })
        else if (action === 'forward') await page.goForward({ timeout: cfg.navigationTimeoutMs })
        else if (action === 'reload') await page.reload({ timeout: cfg.navigationTimeoutMs })
        else throw engineError('ARG_INVALID', `history 不支持 ${action}`, '可用：back / forward / reload')
        const snapshot = await observe(page, id)
        return { action, url: page.url(), tab: id, snapshot }
      }))
    },

    async tabsAction({ action = 'list', url, tab } = {}) {
      return enqueue(() => track('browser_tabs', action, async () => {
        if (action === 'list') {
          return { tabs: engine.status().tabs, activeTab: activeTabId }
        }
        if (action === 'new') {
          await launch()
          const page = await context.newPage()
          const id = registerPage(page)
          activeTabId = id
          if (url) {
            const safe = assertSafeUrl(url)
            await page.goto(safe, { timeout: cfg.navigationTimeoutMs, waitUntil: 'domcontentloaded' })
          }
          const snapshot = await observe(page, id)
          return { tab: id, url: page.url(), snapshot }
        }
        if (action === 'select') {
          if (!tab || !tabs.has(tab)) throw engineError('TAB_UNKNOWN', `标签页 ${tab || '(空)'} 不存在`, '先 browser_tabs(action=list)。')
          activeTabId = tab
          const snapshot = await observe(tabs.get(tab), tab)
          return { tab, snapshot }
        }
        if (action === 'close') {
          if (!tab || !tabs.has(tab)) throw engineError('TAB_UNKNOWN', `标签页 ${tab || '(空)'} 不存在`, '先 browser_tabs(action=list)。')
          await tabs.get(tab).close()
          return { closed: tab, tabs: engine.status().tabs }
        }
        throw engineError('ARG_INVALID', `tabs 不支持 ${action}`, '可用：list / new / select / close')
      }))
    },

    /** 截图：落盘 + 带回 PNG base64（工具面直接把图给模型，不用再 read_image）。 */
    async screenshot({ fullPage = false, tab } = {}) {
      return enqueue(() => track('browser_screenshot', fullPage ? 'fullPage' : 'viewport', async () => {
        const { page } = await ensureTab(tab)
        const buffer = await page.screenshot({ fullPage: !!fullPage })
        const file = path.join(screenshotsDir, `shot-${Date.now()}-${Math.floor(Math.random() * 1e4)}.png`)
        fs.writeFileSync(file, buffer)
        return {
          path: file,
          bytes: buffer.length,
          mimeType: 'image/png',
          data: buffer.toString('base64'),
          tab: activeTabId,
        }
      }))
    },

    /** 实时画面（工作台 /api/screenshot 用：不落盘，直接返回 PNG Buffer）。 */
    async screenshotBuffer({ tab } = {}) {
      const { page } = await ensureTab(tab)
      return page.screenshot({ fullPage: false })
    },

    /** 任意 JS 执行：默认关闭，如实返回 NOT_IMPLEMENTED（不伪造结果）。 */
    async evaluate({ script, tab } = {}) {
      if (!cfg.allowEvaluate) {
        throw engineError('NOT_IMPLEMENTED',
          'browser_evaluate 默认关闭（安全默认：页面脚本面不向模型开放）',
          '确有需要时在 cordis 配置 allowEvaluate: true 或环境变量 DSH_BROWSER_ALLOW_EVALUATE=true，重启服务后生效。')
      }
      return enqueue(() => track('browser_evaluate', String(script).slice(0, 80), async () => {
        const { id, page } = await ensureTab(tab)
        const out = await page.evaluate(String(script))
        return { tab: id, result: out === undefined ? null : out }
      }))
    },

    async close() {
      return enqueue(() => track('browser_close', '', async () => {
        return { closed: await shutdown() }
      }))
    },
  }

  return engine
}
