/**
 * 浏览器引擎控制器：Playwright 持久化上下文 + ref 快照交互。
 *
 * 设计口径（借鉴 Playwright MCP / dsh-playwright-browser，能力自建）：
 *   - 懒启动：第一次导航才拉起浏览器；探测链 playwright chromium 缓存
 *     → msedge → chrome，全失败给结构化错误与安装提示。
 *   - 基础默认有头（headless:false，standalone 调试看得见点击/打字）；嵌入主区时
 *     relay 把形态默认改为无头（主区即实时镜像，零弹窗），登录态持久化
 *     （userDataDir 落 hostDir/profile，跨重启保留 cookie）。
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
import { createRequire } from 'node:module'
import { createProcessOps, reapOrphanBrowsers, isProfileLockError } from './orphans.mjs'
import { mulberry32, randInt, resolveHumanProfile, bezierPath, moveDurationMs, moveDelays, typingPlan, scrollPlan, stealthInitScript, uaClientHints } from './human.mjs'
import { openInput, closeInput } from './input.mjs'
import { readVault, writeVault, vaultSummary } from './login-vault.mjs'
import { createGovernor } from './governor.mjs'
import { isMissingBrowserError, resolvePlaywrightCli, ensureBrowserInstalled } from './ensure-browser.mjs'

/* --------------------------------------------------------------------------
 * 端口契约（单一真源）
 * ------------------------------------------------------------------------ */

/**
 * 能力模块经 ctx.engine.* 可调用的引擎方法面（内核端口 ENGINE 面）的唯一真源。
 * tools/kernel/ports.mjs 直接 import 本清单生成转发包装，不再各自手抄镜像——
 * 两份手抄表会漂移（曾出现能力引用的方法不在端口面，调用即 TypeError）。
 * test/ports-parity.test.mjs 注入假 playwright 建真引擎逐条核对：
 *   ① 清单每个方法都真实存在于引擎实例；② 端口面键集合 == 本清单（不多不少）。
 * 引擎实例另有宿主直用的方法（input/setHeadless/suspend/resume/watchFrames 等），
 * 不经能力端口，故不在本清单；增删端口面须同步本清单并通过 parity 测试。
 * upload 必须在列：capabilities/interaction.mjs 的 browser_upload handler 调
 * ctx.engine.upload，漏在清单外时经 relay 路径调用即 TypeError（2026-11-25 修复）。
 */
export const ENGINE_PORT_METHODS = Object.freeze([
  'navigate', 'snapshot', 'click', 'fill', 'press', 'select', 'scroll', 'act', 'drag',
  'wait', 'history', 'tabsAction', 'screenshot', 'screenshotBuffer',
  'evaluate', 'upload', 'close', 'status', 'actionLog',
])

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
  /* 资源回收：空闲多久没人用就挂起浏览器（释放进程，保留 profile 与标签日志），
     0 = 关闭空闲回收。下次该会话再有动作时懒重启并恢复标签页。 */
  idleTimeoutMs: 1800000,
  /* 同时最多跑几个浏览器进程（LRU 上限）：超了就把最久未用的挂起。0 = 不限。 */
  maxRunningEngines: 6,
  /* 回收巡检周期：多久扫一次空闲/超限引擎。 */
  reapIntervalMs: 30000,
  /* 重启后是否恢复上次的标签页（落盘在 <hostDir>/tabs.json）。 */
  restoreTabs: true,
  /* 恢复上限：只恢复最近 N 个标签页（0 = 全部）。**不限制新开**，只给恢复这条启动
     关键路径封顶：每页串行 goto 各等一次导航超时，N 大了会让回收后第一个工具调用卡
     几分钟，内存也按 N 个渲染进程堆。落盘时同样按 N 裁剪，旧的超大 tabs.json 自愈。 */
  maxRestoreTabs: 8,
  /* 孤儿进程兜底：启动前清扫父进程已死的残留浏览器；撞 profile 锁时强清重试。 */
  reapOrphans: true,
  /* 启动兜底超时：单次 launchPersistentContext 超过它就判失败换下一候选，
     防止驱动/杀毒/坏 profile 把启动挂死、进而卡死整条动作队列。0 = 不限。 */
  launchTimeoutMs: 60000,
  /* 关闭兜底超时：挂起/重置时 saveVault 与 ctx.close 各自的上限；超时后强杀
     占用本 profile 的进程兜底，保证回收巡检/停服不会被一个卡死的浏览器拖住。0 = 不限。 */
  shutdownTimeoutMs: 15000,
  /* 截图保留上限：screenshots 目录只留最近 N 张 shot-*.png，旧的自动删。
     截图是落盘产物，无上限会在长会话里无限吃磁盘。0 = 不清理。 */
  maxScreenshotFiles: 200,
  /* 礼貌调度器主机状态 TTL：闲置域名条目过期修剪，防 hosts 表无界增长。0 = 不修剪。 */
  hostTtlMs: 600000,
  /* 登录态保险箱：把 cookie 存到会话目录之外（sessions/login-vault），新会话/重启后注回去。
     profile 本身不共享（Chrome 有进程级锁），只共享 cookie——这样「换个会话就掉登录」不再发生。 */
  loginVault: true,
  /* 拟人操作：鼠标走贝塞尔轨迹 + 最小急动度 + 微颤、按键带高斯抖动与词间停顿、
     滚轮分多次动量衰减、点击按住几十毫秒。代价是每个动作多 20–60ms。
     速度优先时设 DSH_BROWSER_HUMANIZE=false（动作回到 5–20ms）。 */
  humanize: true,
  /* 拟人档位：fast（默认，动作 ~25ms/字符）/ normal（~90ms，过行为风控）/ careful（~185ms）。
     normal/careful 的鼠标轨迹按真实时间间隔逐点送达（fast 为速度批量同帧发）。 */
  humanizeProfile: 'fast',
  /* 点击按住时长下限（ms）：0 = 用档位默认（fast 档 1–4ms 等于同帧按下松开）。
     行为风控对「按下即松开」敏感时，设 60–120 模拟真人点击按住时长。 */
  minClickHoldMs: 0,
  /* 反自动化指纹补丁：navigator.webdriver、chrome.runtime、plugins、WebGL 厂商串等。 */
  stealth: true,
  /* 可选驱动：'patchright'（Playwright 的 stealth 分支，需要自行安装）。默认用 playwright。 */
  stealthDriver: '',
  /* 礼貌调度：每主机导航间隔+抖动、跨会话导航并发上限、429/风控指数退避、每引擎动作限速。
     把「像攻击的突发流量形状」在引擎侧消掉，降低触发人机验证/被判爬虫的概率。
     DSH_BROWSER_POLITE=false 关闭（回到无间隔直发）。 */
  polite: true,
  navGapMs: 900,
  navGapJitterMs: 400,
  maxConcurrentNav: 2,
  actionRate: 8,
  backoffBaseMs: 4000,
  backoffMaxMs: 60000,
  /* 跨平台内核兜底：启动候选链全失败且判明「没有浏览器内核」时，自动跑一次
     `playwright install chromium` 再重试（macOS 全新安装最常见——安装链 --ignore-scripts
     跳过浏览器下载、又没有系统 Edge 兜底）。单一真源，任何平台开箱即用。
     DSH_BROWSER_AUTO_INSTALL=false 关闭（回到只给安装提示的旧行为）。 */
  autoInstallBrowser: true,
  /* 自动安装 Chromium 的超时（ms）：下载 ~150MB，慢网络给足 10 分钟；超时强杀并回落安装提示。 */
  autoInstallTimeoutMs: 600000,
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
  ['DSH_BROWSER_IDLE_TIMEOUT_MS', 'idleTimeoutMs', 'number'],
  ['DSH_BROWSER_MAX_ENGINES', 'maxRunningEngines', 'number'],
  ['DSH_BROWSER_REAP_INTERVAL_MS', 'reapIntervalMs', 'number'],
  ['DSH_BROWSER_RESTORE_TABS', 'restoreTabs', 'boolean'],
  ['DSH_BROWSER_MAX_RESTORE_TABS', 'maxRestoreTabs', 'number'],
  ['DSH_BROWSER_REAP_ORPHANS', 'reapOrphans', 'boolean'],
  ['DSH_BROWSER_LAUNCH_TIMEOUT_MS', 'launchTimeoutMs', 'number'],
  ['DSH_BROWSER_SHUTDOWN_TIMEOUT_MS', 'shutdownTimeoutMs', 'number'],
  ['DSH_BROWSER_MAX_SCREENSHOT_FILES', 'maxScreenshotFiles', 'number'],
  ['DSH_BROWSER_HOST_TTL_MS', 'hostTtlMs', 'number'],
  ['DSH_BROWSER_LOGIN_VAULT', 'loginVault', 'boolean'],
  ['DSH_BROWSER_HUMANIZE', 'humanize', 'boolean'],
  ['DSH_BROWSER_HUMANIZE_PROFILE', 'humanizeProfile', 'string'],
  ['DSH_BROWSER_MIN_CLICK_HOLD_MS', 'minClickHoldMs', 'number'],
  ['DSH_BROWSER_STEALTH', 'stealth', 'boolean'],
  ['DSH_BROWSER_STEALTH_DRIVER', 'stealthDriver', 'string'],
  ['DSH_BROWSER_POLITE', 'polite', 'boolean'],
  ['DSH_BROWSER_NAV_GAP_MS', 'navGapMs', 'number'],
  ['DSH_BROWSER_NAV_GAP_JITTER_MS', 'navGapJitterMs', 'number'],
  ['DSH_BROWSER_MAX_CONCURRENT_NAV', 'maxConcurrentNav', 'number'],
  ['DSH_BROWSER_ACTION_RATE', 'actionRate', 'number'],
  ['DSH_BROWSER_BACKOFF_BASE_MS', 'backoffBaseMs', 'number'],
  ['DSH_BROWSER_BACKOFF_MAX_MS', 'backoffMaxMs', 'number'],
  ['DSH_BROWSER_AUTO_INSTALL', 'autoInstallBrowser', 'boolean'],
  ['DSH_BROWSER_AUTO_INSTALL_TIMEOUT_MS', 'autoInstallTimeoutMs', 'number'],
]

/* 这几个数字字段允许 0（idleTimeoutMs=0 禁用空闲回收；maxRunningEngines=0 不限；
   maxRestoreTabs=0 恢复全部；navGapMs=0 无间隔；maxConcurrentNav=0 不限并发；
   actionRate=0 不限动作速率；launchTimeoutMs/shutdownTimeoutMs=0 不限时；
   maxScreenshotFiles=0 不清理截图；hostTtlMs=0 不修剪主机表；minClickHoldMs=0 用档位默认按住时长）。
   其余数字字段仍要求 >0（0 超时 / 0 视口 / 0 巡检周期无意义）。 */
const ZERO_OK_NUMBER_FIELDS = new Set(['idleTimeoutMs', 'maxRunningEngines', 'maxRestoreTabs', 'navGapMs', 'maxConcurrentNav', 'actionRate', 'launchTimeoutMs', 'shutdownTimeoutMs', 'maxScreenshotFiles', 'hostTtlMs', 'minClickHoldMs'])

/** 环境变量 + 显式覆盖 → 引擎配置（默认值兜底）。 */
export function resolveEngineConfig(env = process.env, overrides = {}) {
  const cfg = { ...ENGINE_CONFIG_DEFAULTS }
  for (const [key, field, type] of ENV_FIELDS) {
    const raw = env[key]
    if (raw === undefined || raw === '') continue
    if (type === 'boolean') cfg[field] = /^(1|true|yes)$/i.test(String(raw))
    else if (type === 'number') {
      const num = Number(raw)
      const ok = Number.isFinite(num) && (num > 0 || (num === 0 && ZERO_OK_NUMBER_FIELDS.has(field)))
      if (ok) cfg[field] = Math.floor(num)
    } else cfg[field] = String(raw)
  }
  for (const [field, value] of Object.entries(overrides || {})) {
    if (value === undefined || value === null || value === '') continue
    cfg[field] = value
  }
  return cfg
}

/**
 * 有头/无头裁决（纯函数，可单测）。
 * 嵌入式（有 serviceHost，挂主区）**强制无头**：用户契约「浏览器只在主区镜像、不弹外部
 * 窗口」（2026-11-17 用户明确要求）。有头偏好（<hostDir>/engine.json headless:false）在
 * 嵌入式不再生效 —— 否则下次重启就在主区外弹真 Chrome 窗，正是报障场景；登录/验证码走
 * 主区实时镜像 + /api/input 回放，不需要真窗口。显式环境变量 DSH_BROWSER_HEADLESS 保留
 * 作调试逃生口（两种形态都认）。
 * standalone（无 serviceHost，开发/调试）保持旧优先级：偏好 > cordis 配置 > 默认有头。
 */
export function resolveHeadlessPolicy({ env = process.env, serviceHost = null, engineConfig = null, prefs = null } = {}) {
  const raw = env.DSH_BROWSER_HEADLESS
  if (raw !== undefined && raw !== '') return /^(1|true|yes)$/i.test(String(raw))
  if (serviceHost) return true
  if (prefs && typeof prefs.headless === 'boolean') return prefs.headless
  if (engineConfig && typeof engineConfig.headless === 'boolean') return engineConfig.headless
  return false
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
 * opts.profile=true 时额外返回分阶段耗时（bench 用；引擎调用不带参，零开销）。
 */
export function pageSnapshotFunction(opts) {
  const prof = !!(opts && opts.profile)
  const t = prof ? { query: 0, style: 0, name: 0, path: 0, total: 0 } : null
  const mark = () => (prof ? performance.now() : 0)
  const tStart = mark()
  const INTERACTIVE = 'a, button, input, select, textarea, summary, [role], [contenteditable="true"], [onclick], [tabindex]'
  /* 真正的交互控件角色：heading/img/landmark 不算。observe 用它判断「应用是否已渲染」——
     SPA 空壳常只有一个标题，把标题算成内容会错过几百毫秒后才注入的控件（实战 soak 实测）。 */
  const CONTROL_ROLES = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'slider', 'spinbutton', 'switch', 'tab', 'treeitem'])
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
    /* textContent 比 innerText 快一个量级（innerText 会强制 layout 重算换行盒）。 */
    const text = (el.textContent || '').trim()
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
    /* 只用「按构造即唯一」的短路径，绝不做全文档查询：
       旧实现每向上走一层都 querySelectorAll 验一次唯一性，900 个元素的页面
       光路径生成就吃掉 55ms（占快照开销 93%）。现在：
       - id / data-* 仍走一次精确查询换短选择器（少见，代价可控）；
       - 其余一律 body 起的 nth-of-type 链（同级同标签序号），零文档查询。 */
    if (el.id) {
      try { if (document.getElementById(el.id) === el) return `#${CSS.escape(el.id)}` } catch { /* 非法 id */ }
    }
    for (const attr of ['data-testid', 'data-test', 'data-qa']) {
      const val = el.getAttribute(attr)
      if (!val) continue
      try {
        const byAttr = `[${attr}="${val.replace(/"/g, '\\"')}"]`
        if (document.querySelectorAll(byAttr).length === 1) return byAttr
      } catch { /* 非法属性值 */ }
    }
    const parts = []
    let cur = el
    while (cur && cur !== document.body && cur.parentElement) {
      /* 祖先里有唯一 id 就用它收口：真实站点常见「容器有 id」，路径能短一大截。 */
      if (cur !== el && cur.id) {
        try { if (document.getElementById(cur.id) === cur) { parts.unshift(`#${CSS.escape(cur.id)}`); break } } catch { /* 非法 id */ }
      }
      /* 同标签序号用兄弟指针数（比遍历 live HTMLCollection 快一个量级）；
         只有存在同标签兄弟时才带 :nth-of-type，路径更短。 */
      let index = 1
      let prev = cur
      while ((prev = prev.previousElementSibling)) {
        if (prev.tagName === cur.tagName) index += 1
      }
      let hasAfter = false
      let next = cur
      while ((next = next.nextElementSibling)) {
        if (next.tagName === cur.tagName) { hasAfter = true; break }
      }
      const tag = cur.tagName.toLowerCase()
      parts.unshift(index > 1 || hasAfter ? `${tag}:nth-of-type(${index})` : tag)
      cur = cur.parentElement
    }
    parts.unshift('body')
    return parts.join(' > ')
  }

  const entries = []
  const lines = []
  /* 全局编号：宿主传入 startRef（当前 nextRefId），页内 ref 直接是最终全局编号，
     宿主侧免去 remap 与全文 [ref=] 改写。缺省 0 兼容旧调用方（本地编号）。 */
  const startRef = opts && Number.isFinite(opts.startRef) ? opts.startRef : 0
  let ref = startRef
  let controls = 0
  const sQuery = mark()
  const nodes = document.querySelectorAll(`${INTERACTIVE}, h1, h2, h3, h4, h5, h6, img`)
  const bodyDepth = (() => { let d = 0; let n = document.body; while (n && n.parentElement) { d += 1; n = n.parentElement } return d })()
  if (prof) t.query = mark() - sQuery
  const stats = prof ? { visited: 0, hidden: 0 } : null
  for (const el of nodes) {
    if (stats) stats.visited += 1
    let s = mark()
    const style = window.getComputedStyle(el)
    const skip = skipHidden(el, style)
    if (prof) t.style += mark() - s
    if (skip) { if (stats) stats.hidden += 1; continue }
    const tag = el.tagName.toLowerCase()
    if (tag === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') continue
    if (tag === 'img' && !el.getAttribute('alt')) continue
    const role = el.getAttribute('role') || implicitRole(el)
    if (role === 'generic' || role === 'presentation' || role === 'none') continue
    if (CONTROL_ROLES.has(role)) controls += 1
    ref += 1
    s = mark()
    const name = nameOf(el)
    const value = valueOf(el, role)
    if (prof) t.name += mark() - s
    let node = el.parentElement
    let depth = 0
    while (node && node !== document.body) { depth += 1; node = node.parentElement }
    s = mark()
    const css = cssPath(el)
    if (prof) t.path += mark() - s
    const id = `e${ref}`
    /* 只带定位必需字段：css 是最大头，tag/depth 引擎不用（缩进在 lines 里），去掉可显著减小回传体积。
       name 里的控制字符会破坏回传分帧（\u0001/\u0002 是分隔符），统一压成空格。 */
    entries.push({ ref: id, role, name: name.replace(/[\u0000-\u001f\u007f]/g, ' '), css })
    const label = `${role}${name ? ` "${name}"` : ''}${value ? ` ${value}` : ''}`
    lines.push(`${'  '.repeat(Math.max(depth - bodyDepth + 1, 0))}- ${label} [ref=${id}]`)
  }
  if (prof) { t.total = mark() - tStart; t.stats = stats }
  /* 回传形状很关键：对象数组要 28ms（heavy 页），同内容压成一个字符串只要 1.3ms。
     entries 用 \u0001 分字段、\u0002 分条目；lines 直接并成一整段文本。 */
  const entriesPacked = entries
    .map((item) => `${item.ref}\u0001${item.role}\u0001${item.name}\u0001${item.css}`)
    .join('\u0002')
  return {
    url: location.href,
    title: document.title || '',
    text: lines.join('\n'),
    entriesPacked,
    total: entries.length,
    interactive: controls,
    refBase: startRef,
    ...(prof ? { timings: t } : {}),
  }
}

/** 解析页内打回来的 entries 字符串；也兼容测试里直接给 entries 数组的假页面。 */
export function parseSnapshotEntries(raw) {
  if (raw && typeof raw.entriesPacked === 'string') {
    if (!raw.entriesPacked) return []
    const out = []
    for (const chunk of raw.entriesPacked.split('\u0002')) {
      const [ref, role, name, css] = chunk.split('\u0001')
      if (ref && css) out.push({ ref, role, name, css })
    }
    return out
  }
  return Array.isArray(raw && raw.entries) ? raw.entries : []
}

/* --------------------------------------------------------------------------
 * 引擎本体
 * ------------------------------------------------------------------------ */

function engineError(code, message, hint) {
  return Object.assign(new Error(message), { code, hint: hint || '' })
}

/* --------------------------------------------------------------------------
 * 上传来源解析（2026-11-25）
 * 只做「把来源翻成 Playwright setFiles 能吃的两种形状」：路径字符串 / {name,mimeType,buffer}。
 * 不建仓、不落盘（除调用方给的路径）、不依赖套件间服务——系统自带能力优先。
 * ------------------------------------------------------------------------ */

/** 常见后缀 → MIME。上传控件常按 accept 校验类型，猜错会被前端静默拒绝。 */
const UPLOAD_MIME = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json', '.html': 'text/html',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.wav': 'audio/wav',
})

function mimeOfName(name) {
  return UPLOAD_MIME[path.extname(String(name || '')).toLowerCase()] || 'application/octet-stream'
}

/** DSH 聊天附件对象仓的候选根目录（DSH_HOME 优先，其次显式 env，最后 ~/.dsh）。 */
function attachmentRoots() {
  const roots = []
  if (process.env.DSH_HOME) roots.push(path.join(process.env.DSH_HOME, 'attachments', 'v1', 'objects'))
  if (process.env.DSH_ATTACHMENTS_DIR) roots.push(process.env.DSH_ATTACHMENTS_DIR)
  const home = process.env.USERPROFILE || process.env.HOME
  if (home) roots.push(path.join(home, '.dsh', 'attachments', 'v1', 'objects'))
  return roots
}

/** 聊天附件 id（sha256:<hex> 或裸 hex）→ 对象仓里的绝对路径。 */
export function resolveAttachmentPath(id) {
  const hex = String(id || '').replace(/^sha256:/i, '').trim()
  if (!/^[0-9a-f]{64}$/i.test(hex)) {
    throw engineError('ARG_INVALID', `附件 id 须为 sha256:<64位hex>：${id}`, '用聊天附件 metadata 里的 attachmentId。')
  }
  for (const root of attachmentRoots()) {
    const file = path.join(root, hex.slice(0, 2), hex)
    if (fs.existsSync(file)) return file
  }
  throw engineError('ARG_INVALID', `找不到聊天附件：${hex}`, '附件可能已被清理；在聊天里重新发送后再试。')
}

/** base64 / data URL → Buffer。 */
function decodeBase64(data) {
  let text = String(data == null ? '' : data)
  const m = /^data:[^,]*;base64,/i.exec(text)
  if (m) text = text.slice(m[0].length)
  text = text.replace(/\s+/g, '')
  if (!text) return Buffer.alloc(0)
  return Buffer.from(text, 'base64')
}

/**
 * 组装 setFiles 入参。
 * - 只有路径 ⇒ 原样返回路径数组（Playwright 直读，最省内存）；
 * - 含 documents/attachments ⇒ 全部转成 {name,mimeType,buffer}（Playwright 要求同批同形状）；
 * - 三者都缺省 ⇒ 参数错误；显式空（如 files:[]）⇒ 返回 []，表示清空已选。
 */
export function buildUploadList({ files, documents, attachments } = {}) {
  const pathFiles = (Array.isArray(files) ? files : files ? [files] : []).map((f) => String(f))
  for (const f of pathFiles) {
    if (!path.isAbsolute(f)) throw engineError('ARG_INVALID', `文件路径须为绝对路径：${f}`, '传宿主机绝对路径，或用 documents 传 base64 字节。')
    if (!fs.existsSync(f)) throw engineError('ARG_INVALID', `文件不存在：${f}`, '确认路径正确且文件已生成。')
  }

  const docs = []
  const documentList = Array.isArray(documents) ? documents : []
  for (const d of documentList) {
    if (!d || typeof d !== 'object') throw engineError('ARG_INVALID', 'documents 每项须为 {name, data}', '例：{name:"a.png", data:"<base64>"}')
    const name = String(d.name || '').trim()
    if (!name) throw engineError('ARG_INVALID', 'documents 每项必须有 name', 'name 是上传控件显示的文件名。')
    docs.push({ name, mimeType: d.mimeType || mimeOfName(name), buffer: decodeBase64(d.data) })
  }

  const attachmentList = Array.isArray(attachments) ? attachments : []
  for (const a of attachmentList) {
    const item = typeof a === 'string' ? { id: a } : (a && typeof a === 'object' ? a : {})
    const file = resolveAttachmentPath(item.id)
    const name = item.name || path.basename(file)
    docs.push({ name, mimeType: item.mimeType || mimeOfName(name), buffer: fs.readFileSync(file) })
  }

  if (!pathFiles.length && !docs.length) {
    if (files === undefined && documents === undefined && attachments === undefined) {
      throw engineError('ARG_INVALID', '没有可上传的文件', '传 files（路径）/ documents（base64）/ attachments（聊天附件 id）之一；显式传空数组表示清空已选。')
    }
    return []
  }
  if (docs.length) {
    for (const f of pathFiles) docs.push({ name: path.basename(f), mimeType: mimeOfName(f), buffer: fs.readFileSync(f) })
    return docs
  }
  return pathFiles
}

/** Playwright 的导航超时：name=TimeoutError 或消息里带 'Timeout ... exceeded'。 */
function isNavigationTimeout(error) {
  if (!error) return false
  if (error.name === 'TimeoutError') return true
  return /Timeout\s+\d+ms\s+exceeded/i.test(String(error.message || ''))
}

/** 把裸 Playwright 网络错误翻译成人话 + 统一 NAV_FAILED 代码，模型/用户都不用猜 net::ERR_*。 */
function navFailure(error, url) {
  const raw = String((error && error.message) || error || '')
  const m = raw.match(/net::(ERR_[A-Z_]+)/)
  const code = m ? m[1] : ''
  const reason = ({
    ERR_NAME_NOT_RESOLVED: '域名解析失败（网址拼错或域名不存在）',
    ERR_CONNECTION_REFUSED: '连接被拒绝（目标端口没有服务）',
    ERR_CONNECTION_TIMED_OUT: '连接超时（目标不可达或被防火墙丢弃）',
    ERR_TIMED_OUT: '连接超时（目标不可达或被防火墙丢弃）',
    ERR_ADDRESS_UNREACHABLE: '地址不可达',
    ERR_INTERNET_DISCONNECTED: '网络已断开',
    ERR_CONNECTION_RESET: '连接被重置',
    ERR_SSL_PROTOCOL_ERROR: 'TLS/SSL 握手失败',
    ERR_CERT_AUTHORITY_INVALID: '证书不受信任',
  })[code] || (code ? `网络错误 ${code}` : '导航失败')
  return engineError('NAV_FAILED', `无法打开 ${url}：${reason}`,
    '检查网址与网络后重试；若目标确不可达，换一个可达地址，不要反复重试同一地址。')
}

/** 是否落在 Chromium 网络错误页（chrome-error://）：此时再 evaluate 只会抛「context destroyed」。 */
function isChromeErrorPage(page) {
  try { return /^chrome-error:/i.test(page.url() || '') } catch { return false }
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
 * 驱动解析：默认 playwright；显式要 patchright（Playwright 的 stealth 分支，收敛
 * Runtime.enable / Console.enable 这类 CDP 泄漏面）且本机装了就用它——两者 API 兼容。
 *
 * 为什么用 require 而不是 import()：宿主（dsh）自带热重载钩子在 CJS 缓存里留下过半初始化的
 * playwright-core（`require('./lib/coreBundle').inprocess` 为 undefined → 「reading 'playwright'」），
 * 而 ESM 的模块表一旦缓存就无法再读盘。这里先用 createRequire 清掉 playwright 相关缓存再同步加载，
 * 能绕开被污染的半成品；require 不可用时再退回原来的 import()。
 */
const engineRequire = createRequire(import.meta.url)

/** 只清 playwright / playwright-core 的 CJS 缓存：半初始化的 coreBundle 会让整个驱动变 undefined。 */
function purgePlaywrightCache() {
  try {
    for (const key of Object.keys(engineRequire.cache)) {
      if (/[\\/]playwright(-core)?[\\/]/.test(key)) delete engineRequire.cache[key]
    }
  } catch { /* 清不掉就照常尝试，失败由调用方报错 */ }
}

async function loadPlaywright(cfg) {
  purgePlaywrightCache()
  if (String(cfg?.stealthDriver || '').toLowerCase() === 'patchright') {
    try { return engineRequire('patchright') } catch { /* 没装：回落 playwright，不报错 */ }
  }
  try { return engineRequire('playwright') } catch { /* 打包形态拿不到 CJS 时退回 ESM */ }
  return import('playwright')
}

/**
 * @param {object} options
 * @param {string} options.hostDir       宿主数据目录（profile/ 与 screenshots/ 落这里）
 * @param {object} [options.config]      resolveEngineConfig 的产物（默认再解析一次环境变量）
 * @param {object} [options.playwright]  注入的 playwright 模块（测试用；缺省动态 import）
 * @param {object} [options.processOps]  注入的进程操作面（孤儿清扫用；测试注入假枚举）
 */
/** 反自动化 UA 缓存：本会话目录 + 上层共享目录各存一份，尽量只付一次「探测 + 重启」的代价。
 *  缓存里必须同时记下内核完整版本（CDP product，如 156.0.8078.4）：
 *  Chrome 的 UA 字符串本来就做「版本削减」（报 major.0.0.0 是正常行为），完整版本只出现在
 *  UA-CH 里；历史版本曾把补丁值当真实 UA 存下来，还拿削减版当完整版，反而更假。 */
const UA_RE = /\) Chrome\/\d+\.\d+\.\d+\.\d+ Safari\//
const UA_BUILD_RE = /Chrome\/(\d+\.\d+\.\d+\.\d+)/

function uaBuildOf(ua) {
  const m = UA_BUILD_RE.exec(String(ua || ''))
  return m ? m[1] : ''
}

function uaMajorOf(ua) {
  const build = uaBuildOf(ua)
  return build ? build.split('.')[0] : ''
}

function uaCacheFiles(hostDir) {
  return [path.join(hostDir, 'ua.json'), path.join(hostDir, '..', 'ua-cache.json')]
}

/** 读回 { ua, build }；没有可信缓存返回 null。 */
export function readUaCache(hostDir) {
  for (const file of uaCacheFiles(hostDir)) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!data || data.version !== 2) continue
      const ua = data.ua
      if (typeof ua !== 'string' || !UA_RE.test(ua)) continue
      const build = String(data.build || '')
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(build)) continue
      /* 大版本必须一致：串了值/换了内核的缓存不能拿去当 HTTP 头。 */
      if (build.split('.')[0] !== uaMajorOf(ua)) continue
      return { ua, build }
    } catch { /* 没有缓存或坏文件：继续找下一个 */ }
  }
  return null
}

export function writeUaCache(hostDir, ua, build) {
  const value = String(ua || '')
  if (!UA_RE.test(value)) return
  const full = String(build || uaBuildOf(value) || '')
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(full)) return
  const payload = JSON.stringify({ version: 2, ua: value, build: full, at: new Date().toISOString() })
  for (const file of uaCacheFiles(hostDir)) {
    try { fs.writeFileSync(file, payload) } catch { /* 只影响下次启动的头 */ }
  }
}

/** 真实 UA → 可对外使用的 UA：只删 Headless 一词（保留前面的空格：正牌是 `) Chrome/156…`）。 */
function chromeUaFrom(raw) {
  const ua = String(raw || '').replace(/Headless(?=Chrome)/, '')
  return UA_RE.test(ua) ? ua : ''
}

/**
 * 读浏览器真实 UA 与完整版本。
 * 必须走 CDP 的 Browser.getVersion：页面里的 navigator.userAgent 会被我们自己的 stealth
 * 补丁改写，用它探测等于照镜子（这正是假版本号被写进缓存的根因）。
 * UA 字符串按 Chrome 的削减规则保留 `major.0.0.0`；完整版本从 product（`Chrome/156.0.8078.4`）取，
 * 只用于 UA-CH 的高熵字段——两者都必须是内核对外的真实值。
 */
async function detectRealUserAgent(page) {
  let session = null
  try {
    const ctx = page.context()
    if (ctx && typeof ctx.newCDPSession === 'function') {
      session = await ctx.newCDPSession(page)
      const info = await session.send('Browser.getVersion')
      const ua = chromeUaFrom(info && info.userAgent)
      const build = uaBuildOf(String((info && info.product) || ''))
      if (ua) return { ua, build: build || uaBuildOf(ua) }
    }
  } catch { /* CDP 不可用（接管的老驱动）：回落页面 */ }
  finally { try { if (session) await session.detach() } catch { /* 已断开 */ } }
  try {
    const ua = chromeUaFrom(await page.evaluate(() => navigator.userAgent))
    return ua ? { ua, build: uaBuildOf(ua) } : null
  } catch { return null }
}

/**
 * 落地页是不是「登录页」：只在跨主机跳到 login./passport./sso./signin./auth. 这类主机时算。
 * 同主机内的登录路径不算（用户本来就可能主动打开登录页）。
 * 目的：登录态失效时直接把结论写进返回值，模型才有机会提示用户扫码，而不是反复重试同一个动作。
 */
export function loginRedirectNote(requested, landed) {
  try {
    const a = new URL(String(requested || ''))
    const b = new URL(String(landed || ''))
    if (a.host === b.host) return ''
    if (!/^(login|passport|sso|signin|auth)\./i.test(b.host)) return ''
    return `被重定向到登录页（${b.host}）：当前登录态已失效，需要重新登录（可扫码）后再继续`
  } catch { return '' }
}

/**
 * 页内人机验证探针：只「识别」常见挑战容器，返回类型字符串；不做任何破解。
 * 识别到的挑战交给工作台人工过一次，再由登录态保险箱持久化——这是合规且稳定的闭环。
 */
export function challengeProbe() {
  const has = (s) => { try { return !!document.querySelector(s) } catch { return false } }
  if (has('#nc_1_wrapper, #nc_1_n1z, .nc-container, #baxia-dialog-content')) return 'slider'
  if (has('.geetest_panel, .geetest_widget, .geetest_holder')) return 'geetest'
  if (has('#tcaptcha_transform, #tcaptcha_popup, .tcaptcha-popup')) return 'tcaptcha'
  if (has('iframe[src*="captcha"], iframe[src*="punish"], iframe[src*="_____tmd_____"]')) return 'iframe-challenge'
  return ''
}

/** 把探针结果翻译成给模型的提示：人工过一次 + 保险箱持久化，不自动破解。 */
export function challengeNote(kind) {
  if (!kind) return ''
  return `遇到人机验证（${kind}）：请在浏览器工作台人工完成一次（滑块/点选/扫码），完成后继续；登录态会由保险箱持久化，不自动破解`
}

/**
 * DSH Web 自身 401 鉴权页识别：受控浏览器与宿主浏览器登录态独立，
 * 直接打开宿主 GUI 地址只会拿到一行纯文本（快照树为空）。认出它就给结论，
 * 不让模型对着白屏重试、或试图「登录」宿主 GUI。只匹配固定文案，薄页才调用。
 */
export function dshAuthWallNote(text) {
  if (!/dsh web authentication required/i.test(String(text || ''))) return ''
  return '这是 DSH Web 自身的鉴权页（401）：受控浏览器没有宿主浏览器的认证 cookie，不是目标网站故障。不要重试、不要试图登录宿主 GUI；请让用户在宿主浏览器打开 dsh web 打印的带 token 地址查看界面，受控浏览器继续用于互联网任务'
}

export async function createBrowserEngine({ hostDir, config, playwright, processOps, installBrowser, exec } = {}) {
  if (!hostDir) throw new Error('createBrowserEngine: 缺少 hostDir')
  /* 局部配置必须能覆盖默认值：传 {headless:true} 时 viewport 等未给的键要落到默认，
     否则 launchPersistentContext 收到 viewport.width=undefined 直接起不来。 */
  const cfg = config ? { ...ENGINE_CONFIG_DEFAULTS, ...config } : resolveEngineConfig()
  const pw = playwright || await loadPlaywright(cfg)
  /* 进程执行端口（ctx.os.exec）：孤儿清理与内核自动安装都经由它，不直连 node:child_process。
     旧装配/测试可能不提供端口：此时 ops 为空，孤儿兜底整体跳过（best-effort，不影响浏览器主流程）。 */
  const ops = processOps || (exec?.spawn ? createProcessOps({ spawnFn: exec.spawn }) : null)
  /* 拟人档位（null = 机器节奏）；RNG 每引擎一个，序列不可预测但同引擎内连续变化。 */
  const human = cfg.humanize ? resolveHumanProfile(cfg.humanizeProfile) : null
  const rng = mulberry32((Date.now() ^ (process.pid << 8)) >>> 0)
  /* 礼貌调度器：主机间隔/并发/退避跨会话共享（模块级），动作限速每引擎一份。 */
  const gov = createGovernor(cfg)

  const profileDir = path.join(hostDir, 'profile')
  const screenshotsDir = path.join(hostDir, 'screenshots')
  const prefsFile = path.join(hostDir, 'engine.json')
  const tabsFile = path.join(hostDir, 'tabs.json')
  fs.mkdirSync(profileDir, { recursive: true })
  fs.mkdirSync(screenshotsDir, { recursive: true })

  /* ---- 运行态 ---- */
  let context = null
  let launching = null
  let autoInstallTried = false   // 本引擎是否已自动装过一次 Chromium（防缺内核→装→仍缺的死循环）
  let channelUsed = ''
  let detectedUa = ''            // 本次启动实际使用的 UA（真实内核版本，只去掉了 Headless 一词）
  let detectedUaFull = ''        // 内核完整版本（CDP product，如 156.0.8078.4）：UA 字符串按 Chrome 规则削减成 major.0.0.0，完整值只用于 UA-CH
  let activeTabId = null
  let tabCounter = 0
  const tabs = new Map()          // id → page
  const tabIds = new Map()        // page → id
  const refRegistries = new Map() // tabId → Map(ref → entry)
  /* ref 全局单调编号（跨标签不重号）：否则 T1 的 e3 会在 T2 里静默命中同编号的别的元素，
     比报错更危险。重编号后跨标签 ref 在当前 registry 查不到 → 走 TAB_MISMATCH 明确提示。 */
  let nextRefId = 1
  const tabTitles = new Map()     // tabId → 最近一次已知的 document.title（status 同步读，不能 await）
  const snapshotChars = new Map() // tabId → 最后一次快照字符数
  const mouseAt = new Map()       // tabId → 最近一次鼠标坐标（拟人轨迹的起点）
  const uaSessions = new Map()    // page → CDP 会话（Emulation.setUserAgentOverride 需要会话存活）
  const walls = new Map()         // tabId → 鉴权墙提示（活动页停在 DSH Web 401 纯文本页时非空）
  const counters = { actions: 0, errors: 0, snapshots: 0, inputs: 0, orphansKilled: 0 }
  const actionLog = []

  /* ---- 资源回收 / 标签恢复 ---- */
  let lastActivity = Date.now()   // 最近一次「有人在用」：工具动作 / 输入 / 看帧 / 截图
  let restoring = false           // 正在恢复标签页：抑制日志写回与重复恢复
  let lastRestore = { restored: 0, skipped: 0 }   // 最近一次恢复的实际页数 / 被上限裁掉的页数
  let journalTimer = null         // 标签日志防抖写盘计时器

  /* ---- 登录态保险箱（cookie 跨会话复用）---- */
  let vaultTimer = null           // 保存节流计时器
  let vaultInjected = 0           // 本次启动从保险箱注入了多少条 cookie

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

  /* 控制面独立队列：标签 list/new/select/close 只动标签注册表与活动指针，不读写正在导航的
     页面内容，因此不该排在一条可能挂 30s 的导航后面。页面内容类动作仍走主 chain 互斥。 */
  let controlChain = Promise.resolve()
  function enqueueControl(task) {
    const run = controlChain.then(task, task)
    controlChain = run.then(() => {}, () => {})
    return run
  }

  function logAction(tool, detail, ms, ok, error) {
    actionLog.unshift({ tool, detail, ms: Math.round(ms), ok, error: error ? String(error.message || error).slice(0, 160) : '', at: new Date().toISOString() })
    if (actionLog.length > ACTION_LOG_LIMIT) actionLog.length = ACTION_LOG_LIMIT
  }

  async function track(tool, detail, task) {
    /* 连发压速：单动作不等待，只有 1 秒内动作数超上限才插等待（防「像攻击」的高频形状）。 */
    await gov.paceAction()
    const started = Date.now()
    counters.actions += 1
    touch()
    try {
      const out = await task()
      logAction(tool, detail, Date.now() - started, true)
      scheduleJournal()
      scheduleVault()
      return out
    } catch (error) {
      counters.errors += 1
      logAction(tool, detail, Date.now() - started, false, error)
      throw error
    }
  }

  /* ---- 标签页日志（落盘 + 重启恢复）----
   * Playwright 持久上下文只保登录态（profile），不保标签页：重启后 ctx.pages()
   * 通常只剩一个 about:blank。这里把「开了哪些页 + 哪个是活动页」记到 tabs.json，
   * 下次懒启动时 best-effort 恢复，于是「重开会话还能看到上次的页面」。
   * 只记 http(s) 地址；恢复尽力而为（死链/慢站跳过，绝不阻塞启动）。 */

  function touch() { lastActivity = Date.now() }

  /**
   * 按 maxRestoreTabs 裁剪「待恢复」列表：留最近 N 个，活动页即使排得更早也保一个位。
   * 裁掉的只是恢复候选，不影响当前活着的标签页（新开标签页数不设限）。
   */
  function limitRestoreList(list, activeUrl) {
    const limit = Number.isFinite(cfg.maxRestoreTabs) ? cfg.maxRestoreTabs : 0
    if (!limit || list.length <= limit) return { tabs: list, dropped: 0 }
    const kept = list.slice(-limit)
    if (activeUrl && !kept.some((t) => t.url === activeUrl)) {
      const active = list.filter((t) => t.url === activeUrl).pop()
      /* 活动页顶掉这批里最旧的一位，长度仍是 limit。 */
      if (active) kept[0] = active
    }
    return { tabs: kept, dropped: list.length - kept.length }
  }

  function journalSnapshot() {
    const list = []
    let activeUrl = ''
    for (const [id, page] of tabs) {
      let url = ''
      try { url = page.url() || '' } catch { continue }
      if (!/^https?:\/\//i.test(url)) continue   // about:blank / chrome:// 等不记
      list.push({ id, url })
      if (id === activeTabId) activeUrl = url
    }
    /* 落盘就裁一次：日志不随标签页数量无限膨胀，恢复成本从源头有界。
       把裁掉几页一起记进日志，下次恢复才能如实报告「还有几页没恢复」。 */
    const { tabs: kept, dropped } = limitRestoreList(list, activeUrl)
    return { tabs: kept, dropped, activeUrl, at: new Date().toISOString() }
  }

  function writeJournal() {
    try {
      const snap = journalSnapshot()
      /* 没有可恢复的页就删掉旧日志，避免下次恢复出一堆空页。 */
      if (!snap.tabs.length) { fs.rmSync(tabsFile, { force: true }); return }
      fs.writeFileSync(tabsFile, JSON.stringify(snap, null, 2))
    } catch { /* 宿主目录只读等：本次运行不受影响 */ }
  }

  /** 防抖写盘：一串连续动作（点击/填写）只在落定后写一次。 */
  function scheduleJournal() {
    if (restoring) return
    if (journalTimer) clearTimeout(journalTimer)
    journalTimer = setTimeout(() => { journalTimer = null; writeJournal() }, 800)
    journalTimer.unref?.()
  }

  /** 把当前上下文的 cookie 合进共享保险箱：登录过的站点在这里沉淀，供其它会话/下次启动注入。 */
  async function saveVault() {
    if (!cfg.loginVault || !context || typeof context.cookies !== 'function') return 0
    try {
      const cookies = await context.cookies()
      return writeVault(hostDir, cookies)
    } catch { return 0 }
  }

  /** 节流保存：动作密集时不要每步都跨进程取一次 cookie（5 秒最多一次）。 */
  function scheduleVault() {
    if (!cfg.loginVault || vaultTimer) return
    vaultTimer = setTimeout(() => { vaultTimer = null; saveVault() }, 5000)
    vaultTimer.unref?.()
  }

  function readJournal() {
    try {
      const data = JSON.parse(fs.readFileSync(tabsFile, 'utf8'))
      if (!data || !Array.isArray(data.tabs)) return null
      const all = data.tabs
        .map((t) => (t && typeof t.url === 'string' ? { url: t.url } : null))
        .filter((t) => t && /^https?:\/\//i.test(t.url))
      if (!all.length) return null
      const activeUrl = typeof data.activeUrl === 'string' ? data.activeUrl : ''
      /* 旧版本或外部写坏的超大日志也按上限收：恢复只在最近 N 个上跑。 */
      const { tabs: kept, dropped } = limitRestoreList(all, activeUrl)
      const trimmedBefore = Number(data.dropped) > 0 ? Number(data.dropped) : 0
      return { urls: kept.map((t) => t.url), activeUrl, skipped: trimmedBefore + dropped }
    } catch { return null }
  }

  /** 懒启动后恢复上次标签页（best-effort）。只在「全新空白上下文 + 有日志」时跑。 */
  async function restoreJournal(ctx) {
    if (!cfg.restoreTabs || restoring) return
    lastRestore = { restored: 0, skipped: 0 }
    const journal = readJournal()
    if (!journal) return
    /* 上下文已有非空白页（极少数 channel 会带页）就不覆盖用户现状。 */
    const existing = ctx.pages()
    const meaningful = existing.filter((p) => { try { return /^https?:\/\//i.test(p.url() || '') } catch { return false } })
    if (meaningful.length) return
    restoring = true
    const created = []   // { id, url }
    const restoreOne = async (url, reusePage) => {
      let page = null
      /* 恢复也走礼貌调度：重启瞬间对同一主机并发 N 个 goto 是典型突发形状，
         这里受全局并发上限 + 每主机间隔约束，错峰加载。 */
      const slot = await gov.acquireNav(url)
      try {
        /* 复用第一个空白页，其余新开。 */
        page = reusePage || await ctx.newPage()
        const id = registerPage(page)
        await applyUaHints(page)   /* 恢复页的第一个请求就要带对齐后的 UA-CH 头 */
        const resp = await page.goto(url, { timeout: cfg.navigationTimeoutMs, waitUntil: 'domcontentloaded' })
        gov.reportNav(slot, { status: resp && typeof resp.status === 'function' ? resp.status() : 0 })
        created.push({ id, url })
      } catch {
        /* 死链/超时：跳过这一页。新开的页失败就关掉，避免留下空白孤儿页；复用页保留。
           关页也加超时：渲染进程卡死时 close 可能永不返回，别把启动恢复挂住。 */
        if (!reusePage && page) { try { await withTimeout(page.close(), 5000, '恢复失败页清理') } catch { /* 已关/卡死 */ } }
      } finally {
        gov.releaseNav(slot)
      }
    }
    try {
      /* 并发恢复但受调度器约束（并发上限+主机间隔）：总耗时可控，又不对单主机突发。 */
      await Promise.all(journal.urls.map((url, i) => restoreOne(url, i === 0 ? (existing[0] || null) : null)))
      if (created.length) {
        const match = created.find((c) => c.url === journal.activeUrl)
        activeTabId = (match || created[0]).id
      }
      lastRestore = { restored: created.length, skipped: journal.skipped || 0 }
    } finally {
      restoring = false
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
    tabTitles.set(id, '')
    /* 标题缓存：domcontentloaded 时异步补一次（SPA 后续改标题由 takeSnapshot 再补）。 */
    page.on('domcontentloaded', () => {
      void page.title().then((t) => { if (tabs.has(id)) tabTitles.set(id, t || '') }).catch(() => {})
    })
    page.on('close', () => {
      tabs.delete(id)
      tabIds.delete(page)
      refRegistries.delete(id)
      tabTitles.delete(id)
      snapshotChars.delete(id)
      mouseAt.delete(id)
      walls.delete(id)
      closeInput(page)
      const uaSession = uaSessions.get(page)
      if (uaSession) { uaSessions.delete(page); try { void uaSession.detach().catch(() => {}) } catch { /* 已断 */ } }
      if (activeTabId === id) {
        const rest = [...tabs.keys()]
        activeTabId = rest.length ? rest[rest.length - 1] : null
      }
    })
    return id
  }

  /**
   * 网络侧 UA-CH 对齐：launch 的 userAgent 选项只改 UA 字符串，Sec-CH-UA 请求头仍由
   * 浏览器内核自己生成（bundled Chromium 只报 Chromium，不报 Google Chrome），
   * 与页内补丁的品牌清单对不上——口径不一致本身就是检测点。
   * 用 CDP Emulation.setUserAgentOverride 的 userAgentMetadata 把请求头也换成同一份
   * 清单（uaClientHints 单一真源）。会话必须存活，override 才持续生效，故按 page 缓存。
   * 必须在任何 goto 之前调用；失败静默降级（老驱动/无 CDP 时不影响可用性）。
   */
  async function applyUaHints(page) {
    if (!cfg.stealth || !detectedUa) return
    const hints = uaClientHints(detectedUa, detectedUaFull, process.platform === 'win32' ? 'Win32' : process.platform === 'darwin' ? 'MacIntel' : 'Linux x86_64')
    if (!hints.brands.length) return
    try {
      let session = uaSessions.get(page)
      if (!session) {
        session = await page.context().newCDPSession(page)
        uaSessions.set(page, session)
      }
      await session.send('Emulation.setUserAgentOverride', {
        userAgent: detectedUa,
        userAgentMetadata: {
          brands: hints.brands,
          fullVersionList: hints.fullVersionList,
          platform: hints.platform,
          platformVersion: hints.platformVersion,
          architecture: hints.architecture,
          bitness: hints.bitness,
          model: hints.model,
          mobile: hints.mobile,
          wow64: hints.wow64,
          formFactors: hints.formFactors,
        },
      })
    } catch { /* 降级：请求头保持内核原样 */ }
  }

  /* 启动/关闭的兜底超时包装：0 = 不限（保留旧行为）。超时抛 code=TIMEOUT 的结构化错误，
     由调用方决定重试/强清/换候选——绝不让一个卡死的驱动把整条动作队列挂住。 */
  const launchAttempt = (promise) => {
    if (!(cfg.launchTimeoutMs > 0)) return promise
    let timedOut = false
    const guarded = withTimeout(promise, cfg.launchTimeoutMs, '浏览器启动')
      .catch((error) => { timedOut = !!(error && error.code === 'TIMEOUT'); throw error })
    /* 超时后原启动若姗姗来迟地成功，把迟到的上下文关掉：否则留下一个占着 profile
       的幽灵浏览器，下次启动撞锁。只在确认超时后才关，避免误关正常启动的上下文。 */
    promise.then((late) => {
      if (timedOut && late && typeof late.close === 'function') { try { void late.close().catch(() => {}) } catch { /* 已关 */ } }
    }, () => {})
    return guarded
  }
  const closeAttempt = (ctx) => (cfg.shutdownTimeoutMs > 0 ? withTimeout(ctx.close(), cfg.shutdownTimeoutMs, '浏览器关闭') : ctx.close())

  async function launch() {
    if (context) return context
    if (launching) return launching
    launching = (async () => {
      /* 孤儿清扫不放在启动主路径上：Windows 枚举一次进程要 ~800ms（PowerShell + CIM），
         而真孤儿只会在「profile 被占」时挡路——那种情况下面的撞锁分支会强制清扫并重试。
         常规清扫只在服务启动时做一次（relay.prepare，且不阻塞就绪）。 */
      const attempts = []
      /* stealth：优先用上次探测到的正牌 UA 起（连 HTTP 头一起干净）；首启无缓存则起后再探测并重启一次。
         UA 字符串按 Chrome 削减规则是 major.0.0.0，完整版本另外记（只给 UA-CH 的高熵字段）。 */
      const cachedUa = cfg.stealth ? readUaCache(hostDir) : null
      let uaHint = cachedUa ? cachedUa.ua : ''
      let uaFullHint = cachedUa ? cachedUa.build : ''
      /* 候选链抽成可重跑的函数：首轮全失败且判明「缺内核」时，自动装一次 Chromium 后再调它重试。 */
      const runCandidates = async () => {
        const candidates = []
        if (cfg.executablePath) candidates.push({ label: `executablePath(${cfg.executablePath})`, options: { executablePath: cfg.executablePath } })
        if (cfg.channel) candidates.push({ label: `channel:${cfg.channel}`, options: { channel: cfg.channel } })
        /* 实测（bench/probe-stealth-modes.mjs）：Playwright 默认的 headless 走 chromium_headless_shell，
           淘宝 baxia 会直接判定异常并下发 punish 框；`channel: 'chromium'` 是完整浏览器的新无头模式，
           同一台机器上 punish 从 4 个降到 0。所以反检测模式下优先完整浏览器。 */
        if (cfg.stealth) candidates.push({ label: 'channel:chromium', options: { channel: 'chromium' } })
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
          /* 每个候选最多试两次：首次撞 profile 锁（ProcessSingleton）时强制清扫
             占用该 profile 的进程（无论父进程死活——profile 每会话独占，撞锁即冲突），
             然后原样重试一次。其余错误直接记入明细换下一个候选。 */
          /* 每个候选最多重起一次（换 UA）。计数放在 pass 循环外：放里面会被 pass 递增重置，
             变成「每轮都重起」，启动时间翻几倍。 */
          let relaunched = false
          for (let pass = 0; pass < 2; pass += 1) {
            const launchUa = uaHint
            try {
              const ctx = await launchAttempt(pw.chromium.launchPersistentContext(profileDir, {
                headless: cfg.headless,
                viewport: { width: cfg.viewportWidth, height: cfg.viewportHeight },
                /* 反自动化：去掉 --enable-automation（它会让 navigator.webdriver 为 true、
                   并在窗口上挂「正在受到自动测试软件控制」条），关掉 Blink 的自动化特征，
                   并把 UA 换成与 JS 侧一致的正牌 Chrome（HeadlessChrome 是最显眼的标记）。 */
                ...(cfg.stealth ? {
                  ignoreDefaultArgs: ['--enable-automation'],
                  /* 口径一致：Accept-Language / 时区 / 屏幕尺寸都要和 JS 侧补丁报的对上。
                     locale 决定 Accept-Language 头与 navigator.language；timezoneId 用宿主时区
                     （和 Intl 报的一致）；screen 给一个常见桌面分辨率（无头默认屏幕=视口，很假）。
                     window-size = 视口 + 一点窗口边框，让 outerHeight > innerHeight 像真窗口。 */
                  locale: 'zh-CN',
                  timezoneId: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai' } catch { return 'Asia/Shanghai' } })(),
                  screen: { width: 1920, height: 1080 },
                  args: ['--disable-blink-features=AutomationControlled', `--window-size=${cfg.viewportWidth},${cfg.viewportHeight + 100}`],
                  ...(uaHint ? { userAgent: uaHint } : {}),
                } : {}),
                ...candidate.options,
              }))
              context = ctx
              channelUsed = candidate.label
              /* 真实内核 UA 对齐：缓存里的版本必须与本次启动的内核一致。
                 首启无缓存、缓存是假的、或换了 channel 都会不一致——那就带真实 UA 重起一次，
                 让 HTTP 头与 JS 侧报同一个版本（每个候选只重起一次，避免冷启动死循环）。 */
              if (cfg.stealth) {
                const probe = ctx.pages()[0] || (typeof ctx.newPage === 'function' ? await ctx.newPage() : null)
                /* UA 探测也在启动关键路径上：CDP/evaluate 卡死时 8s 封顶，降级为「无真实 UA」。 */
                let real = null
                if (probe) { try { real = await withTimeout(detectRealUserAgent(probe), 8000, '真实 UA 探测') } catch { real = null } }
                if (real) {
                  detectedUa = real.ua
                  detectedUaFull = real.build
                  uaHint = real.ua
                  uaFullHint = real.build
                  writeUaCache(hostDir, real.ua, real.build)
                } else if (uaHint) {
                  detectedUa = uaHint
                }
                /* 判据是「本次实际用出去的 UA」：拿它和真实值比，才不会每轮都判成不一致。 */
                if (!relaunched && real && launchUa !== real.ua) {
                  relaunched = true
                  context = null
                  try { await closeAttempt(ctx) } catch { /* 已关/超时：下面重起会撞锁再强清 */ }
                  continue   /* 同一候选带真实 UA 重起一次 */
                }
              }
              /* 指纹补丁必须在任何导航之前注入：addInitScript 对之后创建的文档生效。 */
              if (cfg.stealth && typeof ctx.addInitScript === 'function') {
                try {
                  await ctx.addInitScript({
                    content: stealthInitScript({
                      platform: process.platform === 'win32' ? 'Win32' : process.platform === 'darwin' ? 'MacIntel' : 'Linux x86_64',
                      languages: ['zh-CN', 'zh', 'en-US', 'en'],
                      ua: uaHint || undefined,
                      uaFull: uaFullHint || undefined,
                      screen: { width: 1920, height: 1080 },
                    }),
                  })
                } catch { /* 老驱动不支持：stealth 降级，不影响可用性 */ }
              }
              /* 先把保险箱里的 cookie 注回去，再注册页面与恢复标签：
                 恢复出来的页面一加载就是已登录状态，不会先闪一下登录页。
                 注入失败（cookie 全过期/坏数据）不影响启动。 */
              if (cfg.loginVault && typeof ctx.addCookies === 'function') {
                try {
                  const cookies = readVault(hostDir)
                  vaultInjected = cookies.length
                  if (cookies.length) await ctx.addCookies(cookies)
                } catch { vaultInjected = 0 }
              }
              for (const page of ctx.pages()) { registerPage(page); await applyUaHints(page) }
              ctx.on('page', (page) => { registerPage(page); activeTabId = tabIds.get(page); void applyUaHints(page) })
              if (!activeTabId && tabs.size) activeTabId = [...tabs.keys()][0]
              await restoreJournal(ctx)
              return ctx
            } catch (error) {
              const msg = String(error && error.message || error)
              /* 撞 profile 锁或启动超时：都可能有一个占着 profile 的进程在挡路
                 （超时往往是半启动的浏览器卡住了）。强清占用者后重试本候选一次。 */
              const timedOut = !!(error && error.code === 'TIMEOUT')
              if (pass === 0 && ops && cfg.reapOrphans && (isProfileLockError(msg) || timedOut)) {
                try {
                  const swept = await reapOrphanBrowsers({ profileDirs: [profileDir], processOps: ops, force: true })
                  counters.orphansKilled += swept.killed.length
                  if (swept.killed.length) continue   // 清掉了占用者 → 重试本候选
                } catch { /* 清扫失败 → 按原错误记录 */ }
              }
              attempts.push(`${candidate.label}: ${msg.split('\n')[0].slice(0, 200)}`)
              break
            }
          }
        }
        return null
      }
      let ctx = await runCandidates()
      /* 跨平台内核兜底（单一真源，见 ensure-browser.mjs）：全候选失败且明细里判明「没有浏览器
         内核」时，自动跑一次 `playwright install chromium` 再重试候选链。macOS 全新安装最常见
         （安装链 --ignore-scripts 跳过浏览器下载、无系统 Edge 兜底）；Windows/Linux 干净系统同样受益。
         每引擎只试一次；撞锁/超时等非缺内核错误不触发安装。DSH_BROWSER_AUTO_INSTALL=false 关闭。 */
      let installNote = ''
      if (!ctx && cfg.autoInstallBrowser && !autoInstallTried && attempts.some((a) => isMissingBrowserError(a))) {
        autoInstallTried = true
        const cliPath = resolvePlaywrightCli({ driver: cfg.stealthDriver, requireFn: engineRequire })
        process.stderr.write('[browser] 未检测到浏览器内核，自动安装 Playwright Chromium（一次性；DSH_BROWSER_AUTO_INSTALL=false 可关闭）…\n')
        const res = await (installBrowser || ensureBrowserInstalled)({
          cliPath,
          timeoutMs: cfg.autoInstallTimeoutMs,
          /* 安装也要走同一进程端口：端口缺席时 ensure-browser 会明确报错，而非裸 spawn。 */
          ...(exec && exec.spawn ? { spawnFn: exec.spawn } : {}),
        })
        if (res.ok) {
          process.stderr.write('[browser] Chromium 安装完成，重试启动。\n')
          attempts.length = 0
          ctx = await runCandidates()
        } else {
          installNote = `自动安装 Chromium 失败（${res.timedOut ? '超时' : '退出码 ' + res.code}）：${String(res.log).slice(-300)}。`
        }
      }
      if (ctx) return ctx
      throw engineError('ENGINE_LAUNCH_FAILED',
        `浏览器启动失败（已尝试 ${attempts.length} 种方式）`,
        `${installNote}安装 Playwright Chromium（npx playwright install chromium）或系统 Chrome/Edge 后重试。尝试明细：${attempts.join('；')}`)
    })()
    try {
      return await launching
    } finally {
      launching = null
    }
  }

  async function ensureTab(tabId) {
    touch()
    await launch()
    let id = tabId || activeTabId
    if (id && !tabs.has(id)) {
      throw engineError('TAB_UNKNOWN', `标签页 ${id} 不存在`, '用 browser_tabs(action=list) 查看现有标签页。')
    }
    if (!id) {
      const page = await context.newPage()
      id = registerPage(page)
      await applyUaHints(page)
      activeTabId = id
    }
    if (!activeTabId) activeTabId = id
    return { id, page: tabs.get(id) }
  }

  /* ---- 快照 ---- */
  /**
   * 动作后落定：Playwright 的 click/press 只等到导航「提交」，不等新文档 DOM 就绪，
   * 立刻 evaluate 会拍到空页（真实站点上很常见）。这里补一次 domcontentloaded 等待，然后：
   * - 动作没改 DOM（空点击/聚焦/滚动）→ 只让出一个宏任务（~1ms）；
   * - 动作改了 DOM → 再补一帧（~16ms），保证框架的渲染已经提交。
   * 实测 rAF 在无头浏览器里就是整整 16.5ms，无差别等待等于每次动作白扔一帧。
   */
  async function settle(page) {
    try {
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 })
    } catch { /* 未发生导航 / 站点慢：继续拍当前状态 */ }
    try {
      await withTimeout(page.evaluate(() => new Promise((done) => {
        let mutated = false
        let finished = false
        let timer = null
        const finish = () => {
          if (finished) return
          finished = true
          try { observer.disconnect() } catch { /* 页面已销毁 */ }
          if (timer) clearTimeout(timer)
          done()
        }
        const observer = new MutationObserver(() => { mutated = true })
        try {
          observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true })
        } catch { done(); return }
        timer = setTimeout(finish, 200)
        setTimeout(() => {
          if (!mutated) { finish(); return }
          requestAnimationFrame(finish)
        }, 0)
      })), 800, '等待渲染')
    } catch { /* 页面已关闭 / 上下文被导航销毁：按当前状态继续 */ }
  }

  /** 让位一帧 + 一次宏任务：比固定 sleep 快 4 倍，仍能给渲染/事件回调留出机会。 */
  async function nextFrame(page) {
    try {
      await withTimeout(page.evaluate(() => new Promise((done) => {
        requestAnimationFrame(() => setTimeout(done, 0))
      })), 800, '等待渲染')
    } catch { /* 页面已关闭 / 上下文被导航销毁：按当前状态继续 */ }
  }

  /* ---- 拟人输入（humanize 关闭时全部退化为最省时的等价动作）---- */

  /**
   * 亚帧停顿直接跳过：无头里 waitForTimeout(1) 实测代价 ~30ms（等于整整一帧），
   * 而 1–3ms 的「微停顿」在页面上完全看不出来——拟人细节要付钱，但不能付成两帧。
   */
  function sleepMs(page, ms) {
    if (!(ms >= 4)) return Promise.resolve()
    return page.waitForTimeout(ms)
  }

  async function humanPause(page, range) {
    await sleepMs(page, randInt(rng, range[0], range[1]))
  }

  /**
   * 真实鼠标点击：先沿贝塞尔轨迹移动（最小急动度 + 微颤），再按下 → 按住 → 松开。
   * fast 档轨迹点一次并发送达（CDP 队列保序）：4 个点从 48.7ms 降到 4.3ms；
   * normal/careful 档按最小急动度时间规整逐点送达——事件间隔与真人一致，
   * 避免「N 个 mousemove 时间戳全相同」这种显著机器特征。
   * verify（可选）：按下前用同一相对落点复验一次。反应停顿 + 轨迹移动这段时间里
   * 页面可能因懒加载/动画/平滑滚动移位——复验发现移位就改点新坐标，目标被遮挡
   * 或消失就返回 ok:false 交回 Playwright 的 locator.click 处理。
   */
  async function pointerClick(page, tabId, x, y, verify) {
    const input = await openInput(page)
    const from = mouseAt.get(tabId) || {
      x: Math.max(1, x - randInt(rng, 90, 300)),
      y: Math.max(1, y - randInt(rng, 40, 200)),
    }
    if (human) await humanPause(page, human.reactionMs)
    const path = human ? bezierPath(from, { x, y }, rng, human) : [{ x, y }]
    if (human && human.pacedMoves && path.length > 1) {
      const total = moveDurationMs(Math.hypot(x - from.x, y - from.y), rng, human)
      const delays = moveDelays(path, total)
      for (let i = 0; i < path.length; i += 1) {
        if (delays[i] > 0) await sleepMs(page, delays[i])
        await input.move([path[i]])
      }
    } else {
      await input.move(path)
    }
    if (verify) {
      const fresh = await verify()
      if (!fresh || fresh.hittable === false) {
        mouseAt.set(tabId, { x, y })
        return { ok: false }
      }
      if (Number.isFinite(fresh.x) && Number.isFinite(fresh.y)) { x = fresh.x; y = fresh.y }
    }
    mouseAt.set(tabId, { x, y })
    /* 到达后、按下前的短暂停留（normal/careful）：人眼确认落点再按。 */
    if (human && human.pacedMoves) await humanPause(page, human.dwellMs)
    /* fast 档按住时长只有 1–4ms，等于一次帧内按下松开；normal/careful 保留真实停顿。
       minClickHoldMs 给风控敏感站点一个「按住时长下限」的固定参数。 */
    const hold = Math.max(human ? randInt(rng, human.holdMs[0], human.holdMs[1]) : 0, Number(cfg.minClickHoldMs) || 0)
    await input.click(x, y, hold)
    return { ok: true, x, y }
  }

  /** 敲一个字符：走真实 keydown/keypress/input/keyup（换行用 Enter）。 */
  async function typeChar(page, ch) {
    const input = await openInput(page)
    if (ch === '\n' || ch === '\r') { await input.press('Enter'); return }
    await input.type(ch)
  }

  /**
   * 逐字符拟人输入：高斯抖动间隔 + 词间停顿 + 偶发邻键手误与退格。
   * 超过档位阈值的长文本走 insertText（真人填长文也是粘贴，逐字敲反而失真又慢）。
   */
  async function typeText(page, text) {
    const value = String(text ?? '')
    const input = await openInput(page)
    if (!human) {
      await input.type(value)
      return { chars: value.length, pasted: false, degraded: true }
    }
    if (value.length > human.pasteOverChars) {
      await input.insertText(value)
      return { chars: value.length, pasted: true }
    }
    /* 连打的字符攒成一个 keyboard.type 批量发：事件之间的间隔本来就是 0，
       分 N 次发只是多付 N 次 CDP 往返（实测每次 ~2ms），时序特征完全一样。 */
    let burst = ''
    const flush = async () => {
      if (!burst) return
      const chunk = burst
      burst = ''
      await input.type(chunk)
    }
    for (const ev of typingPlan(value, rng, human)) {
      /* 亚帧间隔不等待：见 sleepMs 的注释（waitForTimeout(1) 也要一整帧）。 */
      if (ev.type === 'wait') { await flush(); await sleepMs(page, ev.ms); continue }
      if (ev.type === 'key') {
        if (ev.delayMs > 0) { await flush(); await sleepMs(page, ev.delayMs) }
        burst += ev.key
        continue
      }
      if (ev.type === 'typo') {
        await flush()
        await sleepMs(page, ev.delayMs)
        await typeChar(page, ev.key)
        await sleepMs(page, ev.fixMs)
        await input.press('Backspace')
      }
    }
    await flush()
    return { chars: value.length, pasted: false }
  }

  /**
   * 点一个目标：坐标点击优先（比 locator.click 少掉稳定帧等待与 actionability 轮询），
   * 量框与命中校验合成一次页内调用，验不过才回落 Playwright 的 locator.click
   * （它会自己滚动、等可点、等不被遮挡）。
   */
  async function clickTarget(page, tabId, target) {
    /* 没有真实鼠标（老驱动/假页面）就交回 Playwright 的 locator.click。 */
    if (typeof page.mouse?.click !== 'function') {
      const { locator, entry: plain } = await locatorForTarget(page, tabId, target)
      await locator.click({ timeout: cfg.actionTimeoutMs })
      return plain
    }
    /* 随机落点按比例给出：人不会每次都精准命中正中心。 */
    const aim = { fx: 0.3 + rng() * 0.4, fy: 0.3 + rng() * 0.4 }
    /* ref 路径省一次 locator.count()：唯一性校验和取点合成同一个页内调用。 */
    if (target.ref) {
      const entry = resolveRef(tabId, target.ref)
      const spot = await probeCssPoint(page, entry.css, aim)
      if (spot && spot.matches === 1) {
        if (spot.sized && spot.inViewport && spot.hittable) {
          /* 按下前复验：移位就改点新坐标；被遮挡/消失则走下面的 locator 回落。 */
          const res = await pointerClick(page, tabId, spot.x, spot.y, async () => {
            const s = await probeCssPoint(page, entry.css, aim)
            return s && s.matches === 1 && s.sized ? s : null
          })
          if (res.ok) return entry
        }
      } else if (spot && spot.matches !== 1) {
        throw engineError('STALE_SNAPSHOT',
          `ref=${target.ref}（${entry.role}${entry.name ? ` "${entry.name}"` : ''}）定位到 ${spot.matches} 个元素`,
          '快照已过期；重新 browser_snapshot 后用新 ref。')
      }
    }
    const { locator, entry } = await locatorForTarget(page, tabId, target)
    const probe = await probeClickPoint(locator, aim)
    if (!probe) {
      await locator.click({ timeout: cfg.actionTimeoutMs })
      return entry
    }
    let spot = probe
    /* 元素不在视口里才滚动（scrollIntoViewIfNeeded 本身要 ~35ms），滚完重新取点。 */
    if (!spot.inViewport) {
      try { await locator.scrollIntoViewIfNeeded({ timeout: cfg.actionTimeoutMs }) } catch { /* 元素不可滚动 */ }
      spot = await probeClickPoint(locator, aim)
      /* 平滑滚动/懒加载可能还在移位：等到连续两次取点一致再按（有界，最多 3 轮）。 */
      for (let i = 0; i < 3 && spot; i += 1) {
        await sleepMs(page, 80)
        const again = await probeClickPoint(locator, aim)
        if (!again) break
        const stable = Math.abs(again.x - spot.x) <= 0.5 && Math.abs(again.y - spot.y) <= 0.5
        spot = again
        if (stable) break
      }
    }
    if (!spot || !spot.inViewport || !spot.hittable) {
      await locator.click({ timeout: cfg.actionTimeoutMs })
      return entry
    }
    const res = await pointerClick(page, tabId, spot.x, spot.y, () => probeClickPoint(locator, aim))
    if (!res.ok) await locator.click({ timeout: cfg.actionTimeoutMs })
    return entry
  }

  /** 按 CSS 取点（ref 的 css 路径用）：一次页内调用同时给出唯一性、落点、视口、命中。 */
  async function probeCssPoint(page, css, aim) {
    try {
      return await page.evaluate(([sel, f]) => {
        let nodes
        try { nodes = document.querySelectorAll(sel) } catch { return { matches: -1 } }
        if (nodes.length !== 1) return { matches: nodes.length }
        const el = nodes[0]
        const rect = el.getBoundingClientRect()
        if (!(rect.width >= 2 && rect.height >= 2)) return { matches: 1, sized: false }
        /* 落点取整：实测 Blink 在命中判定与事件派发前就把 CDP 小数坐标取整（clientX/Y 恒整数），
           小数不带来精度，反而让页内校验与实际命中不一致。
           在「可见交集」里取点：元素部分出视口时点可见部分即可，不必回落滚动等待（实测移动目标提速）。 */
        const vw = window.innerWidth || 0
        const vh = window.innerHeight || 0
        const ix = Math.max(rect.x, 0)
        const iy = Math.max(rect.y, 0)
        const iw = Math.max(0, Math.min(rect.x + rect.width, vw) - ix)
        const ih = Math.max(0, Math.min(rect.y + rect.height, vh) - iy)
        const x = Math.round(ix + iw * f.fx)
        const y = Math.round(iy + ih * f.fy)
        const inViewport = iw >= 2 && ih >= 2
        const hit = document.elementFromPoint(x, y)
        const hittable = !!hit && (el === hit || el.contains(hit) || hit.contains(el))
        return { matches: 1, sized: true, x, y, inViewport, hittable }
      }, [css, aim], { timeout: cfg.actionTimeoutMs })
    } catch {
      return null
    }
  }

  /** 一次页内调用同时拿到落点、是否在视口、是否命中：省掉一次 CDP 往返（~5ms）。 */
  async function probeClickPoint(locator, aim) {
    try {
      return await locator.evaluate((el, f) => {
        if (!el.isConnected) return null
        const rect = el.getBoundingClientRect()
        if (!(rect.width >= 2 && rect.height >= 2)) return null
        /* 落点取整 + 可见交集取点：与 probeCssPoint 同一套实测结论
           （Blink 派发前取整小数坐标；部分可见元素点可见部分，不回落滚动等待）。 */
        const vw = window.innerWidth || 0
        const vh = window.innerHeight || 0
        const ix = Math.max(rect.x, 0)
        const iy = Math.max(rect.y, 0)
        const iw = Math.max(0, Math.min(rect.x + rect.width, vw) - ix)
        const ih = Math.max(0, Math.min(rect.y + rect.height, vh) - iy)
        const x = Math.round(ix + iw * f.fx)
        const y = Math.round(iy + ih * f.fy)
        const inViewport = iw >= 2 && ih >= 2
        const hit = document.elementFromPoint(x, y)
        const hittable = !!hit && (el === hit || el.contains(hit) || hit.contains(el))
        return { x, y, inViewport, hittable }
      }, aim, { timeout: cfg.actionTimeoutMs })
    } catch {
      return null
    }
  }

  /** 填表：拟人档位下先清空、聚焦、再逐字符敲；否则一次 fill 到位。 */
  async function fillTarget(page, tabId, target, text, submit) {
    const { locator, entry } = await locatorForTarget(page, tabId, target)
    const value = String(text ?? '')
    let typed = null
    /* 拟人输入需要真实 keyboard；老驱动/假页面没有就退回一次 fill（typeText 内部会降级）。 */
    const input = human ? await openInput(page) : null
    if (human && input.hasKeyboard && value.length <= human.pasteOverChars) {
      await locator.focus({ timeout: cfg.actionTimeoutMs })
      /* 先全选再打字覆盖：省掉 locator.fill('') 的 actionability 检查（实测 ~30ms）。 */
      await input.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a')
      typed = await typeText(page, value)
    } else {
      await locator.fill(value, { timeout: cfg.actionTimeoutMs })
    }
    if (submit) await locator.press('Enter', { timeout: cfg.actionTimeoutMs })
    return { entry, typed }
  }

  /**
   * 滚动：拟人档位下拆成多次滚轮 tick（动量衰减），否则一次滚轮。
   * tick 走输入通道并发送达，页面上仍然是 N 次 wheel 事件，只是不再逐帧等回执。
   */
  async function scrollByAmount(page, delta) {
    const input = await openInput(page)
    /* 没有真实滚轮（老驱动/假页面）就用页面内滚动，语义等价。 */
    if (input.kind === 'page' && typeof page.mouse?.wheel !== 'function') {
      await page.evaluate((dy) => window.scrollBy(0, dy), delta)
      return 1
    }
    if (human) await humanPause(page, human.reactionMs)
    const plan = human ? scrollPlan(delta, rng, human) : [{ dy: delta }]
    /* 滚轮落点给个轻微偏移：真人滚轮时指针不会钉在视口正中。 */
    const x = Math.round(cfg.viewportWidth / 2 + (rng() - 0.5) * 120)
    const y = Math.round(cfg.viewportHeight / 2 + (rng() - 0.5) * 120)
    await input.wheel(plan.map((step) => ({ x, y, dy: step.dy })))
    return plan.length
  }

  async function takeSnapshot(page, tabId) {
    const startRef = nextRefId
    const raw = await withTimeout(page.evaluate(pageSnapshotFunction, { startRef }), 8000, '页面快照')
    counters.snapshots += 1
    const registry = new Map()
    const entries = parseSnapshotEntries(raw)
    /* 页内已按 startRef 全局编号（refBase 回显与传入一致）：ref 直接用，省去 remap Map、
       逐条 spread 与全文 [ref=] 改写。假页面/旧驱动不回 refBase（或仍本地编号），
       走原 remap 路径，行为不变。 */
    const alreadyGlobal = raw.refBase === startRef
    let full
    if (alreadyGlobal) {
      for (const entry of entries) registry.set(entry.ref, entry)
      nextRefId += entries.length
      full = typeof raw.text === 'string' ? raw.text : (raw.lines || []).join('\n')
    } else {
      const remap = new Map()
      for (const entry of entries) {
        const id = `e${nextRefId++}`
        remap.set(entry.ref, id)
        registry.set(id, { ...entry, ref: id })
      }
      full = (typeof raw.text === 'string' ? raw.text : (raw.lines || []).join('\n'))
        .replace(/\[ref=(e\d+)\]/g, (m, old) => (remap.has(old) ? `[ref=${remap.get(old)}]` : m))
    }
    refRegistries.set(tabId, registry)
    if (typeof raw.title === 'string') tabTitles.set(tabId, raw.title)
    let text = full
    let truncated = false
    if (text.length > cfg.maxSnapshotChars) {
      truncated = true
      text = text.slice(0, cfg.maxSnapshotChars) + `\n…（已截断：完整快照 ${full.length} 字符；已列出的 ref 仍可使用）`
    }
    snapshotChars.set(tabId, text.length)
    return {
      url: raw.url,
      title: raw.title,
      elements: raw.total,
      /* 交互控件数（不含 heading/img）：observe 判断「应用渲染完没有」用它。
         假页面/旧快照没有这个字段时回落 total，行为与原来一致。 */
      interactive: typeof raw.interactive === 'number' ? raw.interactive : raw.total,
      truncated,
      text,
    }
  }

  /* ---- 观察：空白快照多半是「还没画完」 ---- */
  async function waitForQuiet(page, budgetMs) {
    try {
      await page.waitForLoadState('networkidle', { timeout: budgetMs })
    } catch { /* 有长轮询的站点永远不 idle：按预算到点就走 */ }
    await nextFrame(page)
  }

  /** 等 DOM 真的变一次（SPA 注入内容的信号），最多 budget 就到点。 */
  async function waitForDomChange(page, budgetMs) {
    try {
      await withTimeout(page.evaluate((budget) => new Promise((done) => {
        let settled = false
        let timer = null
        const finish = () => {
          if (settled) return
          settled = true
          try { observer.disconnect() } catch { /* 页面已销毁 */ }
          if (timer) clearTimeout(timer)
          requestAnimationFrame(() => setTimeout(done, 0))
        }
        const observer = new MutationObserver(finish)
        timer = setTimeout(finish, budget)
        try {
          observer.observe(document.documentElement, { childList: true, subtree: true })
        } catch { finish() }
      }), budgetMs), budgetMs + 800, '等待页面渲染')
    } catch { /* 页面已关闭 / 导航中：按当前状态继续 */ }
  }

  /**
   * 等页面「动起来」：网络静默与 DOM 变更赛跑，谁先到就继续。
   * 纯静默页（无请求、等 JS 定时器渲内容）不必死等 networkidle 的 500ms 静默窗口。
   */
  async function waitForRender(page, budgetMs) {
    const quiet = waitForQuiet(page, budgetMs).catch(() => {})
    const change = waitForDomChange(page, budgetMs).catch(() => {})
    await Promise.race([quiet, change])
  }

  /**
   * 拍快照的兜底：SPA 首屏常见「domcontentloaded 已到、组件还没挂载」，
   * 这时拍出来是一张接近空白的树，模型只能干等再拍一次（盲等就是这么来的）。
   * 只在树非常薄时多给一个短窗口，正常页面零额外成本。
   */
  async function observe(page, tabId) {
    const snapshot = await takeSnapshot(page, tabId)
    /* 门控用「交互控件数」而不是条目总数：标题/图片不算内容已渲染。
       SPA 空壳常只有一个 heading（实测 250ms 后才注入按钮），按总数早退会错过它们。 */
    const controls = typeof snapshot.interactive === 'number' ? snapshot.interactive : snapshot.elements
    if (controls >= 3) { walls.delete(tabId); return snapshot }
    /* 控件很少的页面可能本来就薄（内容页/文章/鉴权墙）：读一段 body 文本再决定。
       DSH Web 401 鉴权页是纯文本、快照树为空，只有 body 文本能认出它；
       控件 ≥3 的正常页在上面已直接返回，零额外成本。 */
    let readyState = 'complete'
    let bodyText = ''
    try {
      const probe = await withTimeout(page.evaluate(() => ({
        ready: document.readyState,
        text: ((document.body && document.body.innerText) || '').slice(0, 400),
      })), 2000, '读取页面状态')
      if (probe && typeof probe.ready === 'string') readyState = probe.ready
      if (probe && typeof probe.text === 'string') bodyText = probe.text
    } catch { /* 页面已关闭或卡死 */ }
    const wall = dshAuthWallNote(bodyText)
    if (wall) walls.set(tabId, wall)
    /* 有真实控件，或正文足够长（内容页/鉴权墙）→ 认为已渲染；
       只有标题的空壳应用不算，给一个短窗口等控件注入。 */
    if (readyState === 'complete' && (controls > 0 || bodyText.trim().length >= 200)) {
      if (wall) snapshot.authWall = wall
      else walls.delete(tabId)
      return snapshot
    }
    await waitForRender(page, controls === 0 ? 1500 : 800)
    const second = await takeSnapshot(page, tabId)
    const out = second.elements >= snapshot.elements ? second : snapshot
    if (out.elements > 2) walls.delete(tabId)
    else if (wall) { walls.set(tabId, wall); out.authWall = wall }
    return out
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
        await clickTarget(page, tabId, { ref: step.ref, selector: step.selector, text: step.text })
        return
      }
      case 'fill': {
        await fillTarget(page, tabId, { ref: step.ref, selector: step.selector }, step.text, !!step.submit)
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
        await scrollByAmount(page, delta)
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
      /* ref 可能属于别的标签页（用户/并发动作切走了活动标签）：别误报「快照过期」，
         直接指出它在哪、该怎么切回去，模型才不会对着空白页反复重拍快照。 */
      for (const [owner, reg] of refRegistries) {
        if (owner !== tabId && reg && reg.has(String(ref))) {
          throw engineError('TAB_MISMATCH',
            `ref=${ref} 属于标签页 ${owner}，但当前活动标签是 ${tabId || '(无)'}`,
            `先 browser_tabs(action=select, tab=${owner}) 切回去，或给本次动作带 tab=${owner} 参数。`)
        }
      }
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
    const start = { x: sx, y: sy }
    if (human) {
      const fromPoint = mouseAt.get(tabId) || {
        x: Math.max(1, sx - randInt(rng, 120, 320)),
        y: Math.max(1, sy - randInt(rng, 60, 220)),
      }
      await humanPause(page, human.reactionMs)
      const approach = bezierPath(fromPoint, start, rng, human)
      if (human.pacedMoves && approach.length > 1) {
        const delays = moveDelays(approach, moveDurationMs(Math.hypot(start.x - fromPoint.x, start.y - fromPoint.y), rng, human))
        for (let i = 0; i < approach.length; i += 1) {
          if (delays[i] > 0) await sleepMs(page, delays[i])
          await page.mouse.move(approach[i].x, approach[i].y)
        }
      } else {
        for (const point of approach) await page.mouse.move(point.x, point.y)
      }
    } else {
      await page.mouse.move(sx, sy)
    }
    mouseAt.set(tabId, start)
    await page.mouse.down()
    try {
      if (human) {
        /* 真人拖滑块几乎都会过冲一点再回拉修正：这正是滑块风控最看重的轨迹特征。 */
        const distance = Math.hypot(tx - sx, ty - sy)
        const overshoot = Math.round((rng() - 0.5) * 2 * Math.min(8, Math.max(2, distance * 0.04)))
        const path = bezierPath(start, { x: tx + overshoot, y: ty }, rng, { ...human, moveSteps: [18, 34] })
        for (const point of path) {
          await page.mouse.move(point.x, point.y)
          await page.waitForTimeout(randInt(rng, 4, 18))
        }
        if (overshoot) {
          await page.waitForTimeout(randInt(rng, 60, 160))
          await page.mouse.move(tx, ty, { steps: 2 })
        }
        await page.waitForTimeout(randInt(rng, 80, 220))
      } else {
        await page.mouse.move(tx, ty, { steps: moveSteps })
        await page.waitForTimeout(60)
      }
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
    /* 摘掉 attachCast 注册的 close 监听，否则每次切页/停播都遗留一个 once 闭包。 */
    try { if (current.closeHandler) current.page.off?.('close', current.closeHandler) } catch { /* 页面已关闭 */ }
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
      const closeHandler = () => {
        if (caster && caster.session === session) stopCast().catch(() => {})
      }
      caster = { page, tabId, session, closeHandler }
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
      page.once('close', closeHandler)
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
    touch()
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

  /** 关掉浏览器并释放帧订阅状态。persist=true 先把标签页落盘（供下次恢复）；
   *  显式重置（browser_close）传 false 并清掉日志。切无头/空闲挂起/停服都走 persist。 */
  async function shutdown({ persist = true } = {}) {
    await stopCast()
    /* 无论是否落盘，都先掐掉防抖计时器：避免关闭后残留计时器再写一次日志。 */
    if (journalTimer) { clearTimeout(journalTimer); journalTimer = null }
    if (vaultTimer) { clearTimeout(vaultTimer); vaultTimer = null }
    /* 停播轮询计时器与帧订阅一并清空：stopCast 只摘当前 caster，
       castTimer 若还在跑会继续 attachCast，frameSubs 残留会让回收后仍以为有观众。 */
    if (castTimer !== null) { clearInterval(castTimer); castTimer = null }
    frameSubs.clear()
    if (!context) {
      if (!persist) { try { fs.rmSync(tabsFile, { force: true }) } catch { /* 忽略 */ } }
      return false
    }
    if (persist) {
      /* 关之前同步落盘最后一次状态（防抖计时器可能还没触发）。 */
      writeJournal()
      /* 登录态先存再关：每次正常挂起都刷新一遍保险箱。
         渲染进程卡死时 cookies() 可能永不返回——加超时上限，超时放弃本次保存，
         绝不把回收巡检/停服挂在一个卡死的浏览器上。 */
      try {
        await (cfg.shutdownTimeoutMs > 0 ? withTimeout(saveVault(), cfg.shutdownTimeoutMs, '登录态保存') : saveVault())
      } catch { /* 超时/失败不阻塞回收 */ }
    }
    const ctx = context
    context = null
    activeTabId = null
    walls.clear()
    let closeTimedOut = false
    try {
      await closeAttempt(ctx)
    } catch (error) {
      closeTimedOut = !!(error && error.code === 'TIMEOUT')
    }
    if (closeTimedOut && ops && cfg.reapOrphans) {
      /* 卡死的浏览器不肯退：强杀占用本 profile 的进程兜底，释放内存/句柄，
         也避免下次启动撞锁。best-effort，杀不掉也不阻塞回收流程。 */
      try {
        const swept = await reapOrphanBrowsers({ profileDirs: [profileDir], processOps: ops, force: true })
        counters.orphansKilled += swept.killed.length
      } catch { /* 忽略 */ }
    }
    /* 每标签状态兜底清空：正常关闭时 page close 事件会清，但超时强杀时事件可能不来，
       不清就会按累计开过的标签数泄漏（mouseAt/refRegistries/输入会话等）。 */
    for (const page of tabs.values()) { try { closeInput(page) } catch { /* 已关 */ } }
    for (const session of uaSessions.values()) { try { void session.detach().catch(() => {}) } catch { /* 已断 */ } }
    uaSessions.clear()
    tabs.clear()
    tabIds.clear()
    refRegistries.clear()
    tabTitles.clear()
    snapshotChars.clear()
    mouseAt.clear()
    if (!persist) { try { fs.rmSync(tabsFile, { force: true }) } catch { /* 忽略 */ } }
    return true
  }

  /** 截图保留策略：只留最近 maxScreenshotFiles 张 shot-*.png，更旧的删掉。
   *  best-effort：读目录/删文件失败不影响截图本身。每次落盘后调用，防长会话磁盘无界增长。 */
  function pruneScreenshots() {
    const limit = Number.isFinite(cfg.maxScreenshotFiles) ? cfg.maxScreenshotFiles : 0
    if (limit <= 0) return
    try {
      const entries = fs.readdirSync(screenshotsDir)
        .filter((name) => /^shot-.*\.png$/i.test(name))
        .map((name) => {
          const full = path.join(screenshotsDir, name)
          try { return { full, mtime: fs.statSync(full).mtimeMs } } catch { return null }
        })
        .filter(Boolean)
      if (entries.length <= limit) return
      entries.sort((a, b) => a.mtime - b.mtime)
      for (const e of entries.slice(0, entries.length - limit)) {
        try { fs.rmSync(e.full, { force: true }) } catch { /* 占用/已删 */ }
      }
    } catch { /* 忽略 */ }
  }

  /* 标签列表投影：status 与 tabs(list/close)/resume 共用。只读 tabs/tabTitles/activeTabId，
     不碰保险箱读盘/governor 统计——取标签列表不必为此付全量 status 的成本。 */
  function tabListSnapshot() {
    return [...tabs.entries()].map(([id, page]) => {
      let url = ''
      try { url = page.url() || '' } catch { /* 已关闭 */ }
      return { id, url, title: tabTitles.get(id) || '', active: id === activeTabId }
    })
  }

  /* ---- 公开 API ---- */
  const engine = {
    config: cfg,
    profileDir,
    screenshotsDir,

    /** 结构化状态（health/metrics/工具共用；不触发浏览器启动）。 */
    status() {
      const tabList = tabListSnapshot()
      return {
        running: !!context,
        launching: !!launching,
        headless: cfg.headless,
        channel: channelUsed,
        tabs: tabList,
        activeTab: activeTabId,
        /* 活动页若停在 DSH Web 自身 401 鉴权页：工作台据此盖解释层，别让人对着白屏猜。 */
        authWall: walls.get(activeTabId) || '',
        viewport: { width: cfg.viewportWidth, height: cfg.viewportHeight },
        counters: { ...counters },
        watching: frameSubs.size,
        evaluateEnabled: !!cfg.allowEvaluate,
        lastActivity,
        /* 是否留有可恢复的标签日志（工作台据此在重开时自动恢复一次）。 */
        restorable: !!cfg.restoreTabs && fs.existsSync(tabsFile),
        /* 恢复上限（0=全部）与最近一次恢复结果：被裁掉的页不静默消失，工作台可提示。 */
        restoreLimit: Number.isFinite(cfg.maxRestoreTabs) ? cfg.maxRestoreTabs : 0,
        lastRestore: { ...lastRestore },
        /* 拟人/反检测现状：工作台与健康检查据此如实展示「现在像不像真人在操作」。 */
        humanize: human ? human.name : 'off',
        stealth: !!cfg.stealth,
        driver: String(cfg.stealthDriver || 'playwright') || 'playwright',
        /* 实际发出去的 UA（真实内核版本，只去掉 Headless 一词）：排查登录/风控先看这个。
           UA 字符串里的版本号按 Chrome 规则削减成 major.0.0.0，完整版本在 uaFull。 */
        ua: detectedUa || '',
        uaFull: detectedUaFull || '',
        /* 登录态保险箱：共享 cookie 的条数、上次保存时间、本次启动注入了几条。 */
        loginVault: cfg.loginVault
          ? { ...(vaultSummary(hostDir) || { cookies: 0, savedAt: '' }), injected: vaultInjected }
          : null,
        /* 礼貌调度现状：间隔/并发/退避/限速的计数与正在退避的主机，排查「为什么慢/被限」先看这个。 */
        governor: gov.stats(),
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
        walls.delete(id)   /* 新导航作废上一堵墙的结论；observe 按落地页重新识别 */
        /* 礼貌调度：同主机间隔+抖动、跨会话并发上限、429/风控退避都在 withNavigation 里。
           classify 把「状态码 / 人机验证 / 登录墙」回报给调度器决定是否退避。 */
        const result = await gov.withNavigation(safe, async () => {
          /* 超时不等于失败：常见于慢站/被拦的探测域名，此时页面往往已经有可交互内容。
             软失败：拍一张当前快照一并返回，让模型能继续动作，而不是拿一个空错误重来。 */
          let timedOut = false
          let status = 0
          try {
            const resp = await page.goto(safe, { timeout: cfg.navigationTimeoutMs, waitUntil: 'domcontentloaded' })
            if (resp && typeof resp.status === 'function') status = resp.status()
          } catch (error) {
            if (page.isClosed()) throw engineError('TAB_CLOSED', `标签页在导航期间被关闭：${safe}`, '用 browser_tabs(action=list) 查看现有标签页后重试。')
            if (!isNavigationTimeout(error)) throw navFailure(error, safe)
            timedOut = true
            await settle(page)
          }
          /* 落在 chrome-error:// 错误页：再 observe 只会抛「context destroyed」的裸错。
             直接给清晰的 NAV_FAILED，快速失败，不留一个坏标签让模型对着空快照猜。 */
          if (isChromeErrorPage(page)) {
            throw engineError('NAV_FAILED', `无法打开 ${safe}：浏览器落在网络错误页（目标不可达或被拦截）`,
              '检查网址与网络后重试；若目标确不可达，换一个可达地址，不要反复重试同一地址。')
          }
          let snapshot
          try {
            snapshot = await observe(page, id)
          } catch (error) {
            if (page.isClosed()) throw engineError('TAB_CLOSED', `标签页在导航期间被关闭：${safe}`, '用 browser_tabs(action=list) 查看现有标签页后重试。')
            if (isChromeErrorPage(page)) throw engineError('NAV_FAILED', `无法打开 ${safe}：浏览器落在网络错误页（目标不可达或被拦截）`, '检查网址与网络后重试。')
            throw error
          }
          const landed = (() => { try { return page.url() || '' } catch { return safe } })()
          /* 落到 DSH Web 自身 401 鉴权页 = 受控浏览器没有宿主登录态：直接给结论，
             不让模型对着空快照重试、或试图「登录」宿主 GUI。 */
          const wallNote = snapshot.authWall || ''
          /* 被重定向到登录页 = 登录态失效（或本来没登录）。别让模型自己猜：
             直接标出来，它才知道该提示用户扫码，而不是反复重试同一个动作。 */
          const loginNote = wallNote ? '' : loginRedirectNote(safe, landed)
          let kind = ''
          let note = wallNote || loginNote
          if (!note) {
            /* 识别人机验证容器（只识别、不破解）：提示人工过一次，保险箱随后持久化。 */
            try { kind = await withTimeout(page.evaluate(challengeProbe), 1500, '识别人机验证') } catch { /* 页面已关闭/卡死 */ }
            if (typeof kind !== 'string') kind = ''
            note = challengeNote(kind)
          }
          return {
            tab: id,
            url: landed,
            title: snapshot.title,
            snapshot,
            timedOut,
            timeoutMs: cfg.navigationTimeoutMs,
            ...(note ? { note } : {}),
            ...(wallNote ? { authWall: true } : {}),
            __risk: { status, challenge: kind !== '', login: loginNote !== '' },
          }
        }, (out) => out.__risk)
        delete result.__risk   /* 风险信号只给调度器，不暴露给工具调用方 */
        return result
      }))
    },

    async snapshot({ tab } = {}) {
      return enqueue(() => track('browser_snapshot', tab ? `tab=${tab}` : 'active', async () => {
        const { id, page } = await ensureTab(tab)
        const snapshot = await observe(page, id)
        return { tab: id, ...snapshot, ...(snapshot.authWall ? { note: snapshot.authWall } : {}) }
      }))
    },

    async click({ ref, selector, text, tab } = {}) {
      const detail = ref ? `ref=${ref}` : selector ? `sel=${String(selector).slice(0, 60)}` : `text=${String(text || '').slice(0, 40)}`
      return enqueue(() => track('browser_click', detail, async () => {
        const { id, page } = await ensureTab(tab)
        const entry = await clickTarget(page, id, { ref, selector, text })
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
        const { entry, typed } = await fillTarget(page, id, { ref }, text, !!submit)
        if (submit) await settle(page)
        const snapshot = await observe(page, id)
        return {
          filled: `${entry.role}${entry.name ? ` "${entry.name}"` : ''}`,
          submit: !!submit,
          typed: typed ? { chars: typed.chars, pasted: typed.pasted } : null,
          tab: id,
          snapshot,
        }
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

    /** 文件上传：把文件塞进文件控件（Playwright setInputFiles）。
     *  三种来源可混用：
     *   - files：宿主机本机绝对路径（空数组=清空已选）；
     *   - documents：[{name,mimeType?,data}]，data 为 base64（可带 data: 前缀），字节直接进内存、不落盘；
     *   - attachments：[{id,name?,mimeType?} | "sha256:..."]，按 DSH 聊天附件对象仓解析。
     *  mode='chooser' 时先点触发按钮再等 filechooser，覆盖没有真实 <input type=file> 的上传按钮。
     *  只依赖 Playwright 原生 setFiles/setInputFiles（系统自带能力），不引第三方库、不建中间仓。 */
    async upload({ ref, selector, files, documents, attachments, mode = 'input', tab } = {}) {
      const list = buildUploadList({ files, documents, attachments })
      const detail = ref ? `ref=${ref}` : `sel=${String(selector || '').slice(0, 50)}`
      return enqueue(() => track('browser_upload', `${detail} ${list.length} 文件`, async () => {
        const { id, page } = await ensureTab(tab)
        const { locator, entry } = await locatorForTarget(page, id, { ref, selector })
        if (mode === 'chooser') {
          const [chooser] = await Promise.all([
            page.waitForEvent('filechooser', { timeout: cfg.actionTimeoutMs }),
            locator.click({ timeout: cfg.actionTimeoutMs }),
          ])
          await chooser.setFiles(list)
        } else {
          await locator.setInputFiles(list, { timeout: cfg.actionTimeoutMs })
        }
        await settle(page)
        const snapshot = await observe(page, id)
        const names = list.map((f) => (typeof f === 'string' ? path.basename(f) : f.name))
        return { uploaded: names, count: names.length, cleared: names.length === 0, mode, target: `${entry.role}${entry.name ? ` "${entry.name}"` : ''}`, tab: id, snapshot }
      }))
    },

    async scroll({ direction = 'down', amount = 600, tab } = {}) {
      return enqueue(() => track('browser_scroll', `${direction} ${amount}px`, async () => {
        const { id, page } = await ensureTab(tab)
        const delta = direction === 'up' ? -Number(amount) : Number(amount)
        const ticks = await scrollByAmount(page, delta)
        const snapshot = await observe(page, id)
        return { scrolled: `${direction} ${Math.abs(delta)}px`, ticks, tab: id, snapshot }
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
        walls.delete(id)   /* 后退/前进/重载都是新文档：作废上一堵墙的结论 */
        const current = (() => { try { return page.url() || '' } catch { return '' } })()
        return gov.withNavigation(current, async () => {
          let resp = null
          if (action === 'back') resp = await page.goBack({ timeout: cfg.navigationTimeoutMs })
          else if (action === 'forward') resp = await page.goForward({ timeout: cfg.navigationTimeoutMs })
          else if (action === 'reload') resp = await page.reload({ timeout: cfg.navigationTimeoutMs })
          else throw engineError('ARG_INVALID', `history 不支持 ${action}`, '可用：back / forward / reload')
          const snapshot = await observe(page, id)
          return { action, url: page.url(), tab: id, snapshot, ...(snapshot.authWall ? { note: snapshot.authWall, authWall: true } : {}), __risk: { status: resp && typeof resp.status === 'function' ? resp.status() : 0 } }
        }, (out) => { const r = out.__risk; delete out.__risk; return r })
      }))
    },

    async tabsAction({ action = 'list', url, tab } = {}) {
      return enqueueControl(() => track('browser_tabs', action, async () => {
        if (action === 'list') {
          return { tabs: tabListSnapshot(), activeTab: activeTabId }
        }
        if (action === 'new') {
          await launch()
          const page = await context.newPage()
          const id = registerPage(page)
          await applyUaHints(page)
          activeTabId = id
          if (url) {
            const safe = assertSafeUrl(url)
            await gov.withNavigation(safe, async () => {
              let resp
              try {
                resp = await page.goto(safe, { timeout: cfg.navigationTimeoutMs, waitUntil: 'domcontentloaded' })
              } catch (error) {
                if (page.isClosed()) throw engineError('TAB_CLOSED', `标签页在导航期间被关闭：${safe}`, '用 browser_tabs(action=list) 查看现有标签页后重试。')
                if (!isNavigationTimeout(error)) throw navFailure(error, safe)
              }
              if (isChromeErrorPage(page)) throw engineError('NAV_FAILED', `无法打开 ${safe}：浏览器落在网络错误页（目标不可达或被拦截）`, '检查网址与网络后重试。')
              return { __risk: { status: resp && typeof resp.status === 'function' ? resp.status() : 0 } }
            }, (out) => out.__risk)
          }
          const snapshot = await observe(page, id).catch(() => null)
          return { tab: id, url: page.url(), snapshot, ...(snapshot && snapshot.authWall ? { note: snapshot.authWall, authWall: true } : {}) }
        }
        if (action === 'select') {
          if (!tab || !tabs.has(tab)) throw engineError('TAB_UNKNOWN', `标签页 ${tab || '(空)'} 不存在`, '先 browser_tabs(action=list)。')
          activeTabId = tab
          /* 目标页可能正在主队列里导航：observe best-effort，失败不阻断切换本身。 */
          const snapshot = await observe(tabs.get(tab), tab).catch(() => null)
          return { tab, snapshot, ...(snapshot && snapshot.authWall ? { note: snapshot.authWall, authWall: true } : {}) }
        }
        if (action === 'close') {
          if (!tab || !tabs.has(tab)) throw engineError('TAB_UNKNOWN', `标签页 ${tab || '(空)'} 不存在`, '先 browser_tabs(action=list)。')
          await tabs.get(tab).close()
          return { closed: tab, tabs: tabListSnapshot() }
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
        pruneScreenshots()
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
        /* 显式重置：不留标签日志，下次 navigate 是干净浏览器（登录态仍在 profile）。 */
        return { closed: await shutdown({ persist: false }) }
      }))
    },

    /** 生命周期挂起：释放浏览器进程但保留 profile + 标签日志，下次动作懒重启并恢复。
     *  空闲回收 / LRU 超限 / 停服走这里（区别于 browser_close 的显式重置）。
     *  ifIdleMs：空闲回收专用——巡检读到的是陈旧 lastActivity，suspend 又要排动作队列，
     *  排队期间可能来了新动作/有人开始看帧。入队后真正挂起前二次复检，避免把正在用的
     *  浏览器挂起。LRU/停服不传 ifIdleMs（强制挂起）。 */
    async suspend({ ifIdleMs } = {}) {
      return enqueue(async () => {
        if (Number(ifIdleMs) > 0) {
          if (frameSubs.size > 0) return { suspended: false, skipped: 'watching' }
          if (lastActivity && Date.now() - lastActivity <= Number(ifIdleMs)) return { suspended: false, skipped: 'active' }
        }
        const suspended = await shutdown({ persist: true })
        return { suspended }
      })
    },

    /** 恢复上次浏览器：懒启动（含标签页恢复），不附带新导航。工作台重开时调用，
     *  于是「点开上次的会话还能看到上次的页面」。无标签日志时只是拉起空浏览器。 */
    async resume() {
      return enqueue(async () => {
        const wasRunning = !!context
        await launch()
        touch()
        return {
          resumed: true,
          tabs: tabListSnapshot(),
          activeTab: activeTabId,
          /* 只有这一趟真的拉起了新浏览器才有「恢复」可报；已在运行时如实返回 0/0。 */
          restore: wasRunning ? { restored: 0, skipped: 0 } : { ...lastRestore },
        }
      })
    },
  }

  return engine
}
