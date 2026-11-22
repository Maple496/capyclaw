/**
 * @capyclaw/portal — 基础设施能力：服务就绪后，把它的页面「弹」到桌面上给人看。
 *
 * 由来：套件里的服务一直是后台静默起（端口自动分配 → 拉起 → 轮询 /healthz），
 * 人只能在浏览器里自己找地址。这里补上后半截：**服务就绪那一刻**开一个置顶、
 * 无浏览器顶栏的小窗，内容实时跟着服务走；关掉窗口不影响服务。
 *
 * 边界（很重要）：
 *   - 端口分配、单实例、健康检查、进程生命周期都不归这里，归 service-host / service-broker。
 *   - 业务插件不写任何窗口代码，只在 services.json 里声明 `window`（见 README）。
 *   - 本文件只负责「窗口」：Edge/Chromium 的 app 窗口（--app，无地址栏无标签栏），
 *     Win32 部分交给同目录 portal-agent.ps1（常驻子进程，JSON 行协议）。
 *
 * 平台：win32 走 portal-agent.ps1；darwin 走 portal-darwin.mjs（每窗一个独立
 * Chromium --app 进程，topmost/frameless 降级为普通窗，见该文件头注）。
 * 其它平台 openServiceWindow 返回 { skipped }，调用方按「没有弹窗」处理，
 * 绝不影响服务本身。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DarwinPortalAgent, DARWIN_BROWSERS } from './portal-darwin.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const AGENT_SCRIPT = path.join(HERE, 'portal-agent.ps1')

/** 默认窗口尺寸（DIP）：竖长条，贴在屏幕右侧，够看一页内容又不挡主窗。 */
const DEFAULT_SIZE = { width: 820, height: 940 }

/** 浏览器候选：app 窗口只需要 Chromium 内核 + --app。 */
const WIN32_BROWSERS = [
  path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
]
const BROWSER_CANDIDATES = [
  process.env.DSH_PORTAL_BROWSER,
  ...(process.platform === 'darwin' ? DARWIN_BROWSERS : WIN32_BROWSERS),
].filter(Boolean)

export function findPortalBrowser(explicit) {
  for (const candidate of [explicit, ...BROWSER_CANDIDATES]) {
    if (!candidate) continue
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch { /* 继续找下一个 */ }
  }
  return null
}

/** 不可用原因；null 表示可弹窗。 */
export function portalDisabled() {
  const flag = process.env.DSH_PORTAL
  if (flag === '0' || flag === 'off' || flag === 'false') return 'DSH_PORTAL 已关闭'
  if (process.platform === 'win32') {
    if (!fs.existsSync(AGENT_SCRIPT)) return '缺少 portal-agent.ps1（安装不完整）'
    if (!findPortalBrowser()) return '没有找到 Edge/Chrome'
    return null
  }
  if (process.platform === 'darwin') {
    if (!findPortalBrowser()) return '没有找到 Chrome/Edge/Chromium'
    return null
  }
  return `平台 ${process.platform} 暂不支持弹窗`
}

/** 每个服务一个独立浏览器 profile：互不干扰，也不会污染用户自己的浏览器。 */
export function portalProfileDir(key) {
  const base = process.env.DSH_PORTAL_HOME
    || (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'capyclaw', 'portal')
      : path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'capyclaw', 'portal'))
  const dir = path.join(base, String(key || 'default').replace(/[^\w.-]+/g, '-'))
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** DSH_PORTAL_DEBUG=1 时把行协议逐条打出来，排查「弹窗没出现」用。 */
const DEBUG = /^(1|true|on|yes)$/i.test(String(process.env.DSH_PORTAL_DEBUG || ''))
function debug(...args) {
  if (DEBUG) console.error('[portal:debug]', ...args)
}

/** JSON.stringify 的纯 ASCII 版本：PowerShell 5.1 的控制台编码只认这个。 */
function asciiJson(value) {
  return JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

/** 常驻 Win32 助手：一个进程管所有窗口，JSON 行协议。 */
class PortalAgent {
  constructor() {
    this.child = null
    this.seq = 0
    this.pending = new Map()
    this.buffer = ''
    this.starting = null
    // 0 = healthy. Bumped on unexpected exits / spawn failures, reset as soon as the agent
    // answers again, so a crashed or killed agent is respawned on the next request instead of
    // staying dead forever. `stop()` is a deliberate shutdown and must NOT count as a failure —
    // otherwise three normal restarts poison the counter and every later call throws
    // "portal-agent 连续启动失败" until the host process restarts.
    this.failures = 0
    this.stopping = false
  }

  /** 有没有活着的助手（darwin 后端用窗口账本判空，接口对齐）。 */
  get active() { return !!this.child }

  /** 宿主退出钩子：win32 杀掉常驻助手；darwin 后端是空操作（窗口 detached）。 */
  dispose() { try { this.child?.kill() } catch { /* 忽略 */ } }

  async start() {
    if (this.child && this.child.exitCode !== null) this.child = null
    if (this.child) return this.child
    if (this.starting) return this.starting
    if (this.failures >= 3) throw new Error('portal-agent 连续启动失败')
    this.starting = new Promise((resolve, reject) => {
      const child = spawn(
        process.env.DSH_PORTAL_POWERSHELL || 'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', AGENT_SCRIPT],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      )
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => this.onData(chunk))
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        const text = String(chunk).trim()
        if (text) console.error('[portal] agent:', text)
      })
      child.on('error', (error) => {
        this.failures += 1
        this.child = null
        for (const [, entry] of this.pending) entry.reject(error)
        this.pending.clear()
        reject(error)
      })
      child.on('exit', () => {
        // `child.__stopping` 由 stop() 打标：那是我们自己结束的，不算失败。
        if (!this.stopping && !child.__stopping) this.failures += 1
        this.child = null
        for (const [, entry] of this.pending) entry.reject(new Error('portal-agent 已退出'))
        this.pending.clear()
      })
      // 管道对端消失是常态（助手被结束、用户关窗后助手退出）。这些流上的 'error'
      // 若没人接就会变成 uncaughtException，把宿主进程整体带下去。
      child.stdin.on('error', (error) => debug('agent stdin 关闭:', error?.code || error?.message))
      child.stdout.on('error', (error) => debug('agent stdout 关闭:', error?.code || error?.message))
      child.stderr.on('error', () => { /* 忽略 */ })
      this.child = child
      debug('agent 启动 pid=', child.pid)
      resolve(child)
    }).finally(() => { this.starting = null })
    return this.starting
  }

  onData(chunk) {
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        console.error('[portal] agent 输出无法解析:', line.slice(0, 200))
        continue
      }
      debug('agent →', line.length > 300 ? `${line.slice(0, 300)}…` : line)
      const entry = this.pending.get(String(message.id))
      if (!entry) {
        if (!message.ok) console.error('[portal] agent 报错（无对应请求）:', message.error || line.slice(0, 200))
        continue
      }
      this.pending.delete(String(message.id))
      clearTimeout(entry.timer)
      if (message.ok) {
        this.failures = 0
        entry.resolve(message)
      } else entry.reject(new Error(message.error || 'portal-agent 失败'))
    }
  }

  async request(op, payload = {}, timeoutMs = 30000) {
    const child = await this.start()
    if (!child) throw new Error('portal-agent 不可用')
    const id = String(++this.seq)
    // 行协议要穿过 Windows 控制台代码页：非 ASCII 一律转成 \uXXXX，
    // 否则中文标题（marker）会在 PowerShell 侧被解码成乱码，甚至破坏 JSON。
    const message = `${asciiJson({ id, op, ...payload })}\n`
    debug('node →', op, payload.key || '', message.length > 400 ? `${message.length}B` : '')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`portal-agent 超时（${op}）`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        child.stdin.write(message)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  async stop() {
    if (!this.child) return
    // exit 事件是异步到达的：必须给“这一只进程”打标，而不是靠一个稍微提前复位的时间窗。
    this.stopping = true
    this.child.__stopping = true
    try { await this.request('shutdown', {}, 3000) } catch { /* 忽略 */ }
    try { this.child?.stdin.end() } catch { /* 忽略 */ }
    try { this.child?.kill() } catch { /* 忽略 */ }
    this.child = null
    // 主动关停不动 failures；标记复位，下一次意外退出照常计数。
    this.stopping = false
  }
}

const agent = process.platform === 'darwin' ? new DarwinPortalAgent() : new PortalAgent()
let exitHookInstalled = false
function installExitHook() {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once('exit', () => {
    try { agent.dispose() } catch { /* 忽略 */ }
  })
}

/** 声明归一化：services.json 里的 `window` 只要写想要的，其余取默认。 */
export function normalizeWindow(decl = {}) {
  const source = decl && typeof decl === 'object' ? decl : {}
  return {
    title: source.title || '工作台',
    width: Number(source.width) > 0 ? Number(source.width) : DEFAULT_SIZE.width,
    height: Number(source.height) > 0 ? Number(source.height) : DEFAULT_SIZE.height,
    anchor: source.anchor === 'left' || source.anchor === 'center' ? source.anchor : 'right',
    margin: Number.isFinite(Number(source.margin)) ? Number(source.margin) : 24,
    topmost: source.topmost !== false,
    // Chromium app 窗口自带一条 25dip 的标题栏，拆掉原生边框只会多出一条，默认保留。
    frameless: source.frameless === true,
  }
}

/**
 * 打开（或复用）一个弹窗。
 * @returns {Promise<{skipped?:string, key?:string, hwnd?:number, pid?:number, reused?:boolean}>}
 */
export async function openPortalWindow(options = {}) {
  const blocked = portalDisabled()
  if (blocked) return { skipped: blocked }
  const decl = normalizeWindow(options)
  const key = String(options.key || 'default')
  if (!options.url) throw new Error('openPortalWindow 需要 url')
  installExitHook()
  const result = await agent.request('open', {
    key,
    url: String(options.url),
    marker: decl.title,
    title: decl.title,
    w: decl.width,
    h: decl.height,
    anchor: decl.anchor,
    margin: decl.margin,
    topmost: decl.topmost,
    frameless: decl.frameless,
    // A summon (HUD click) raises the window; programmatic reuse stays silent.
    activate: options.activate !== false,
    profile: portalProfileDir(key),
    browser: findPortalBrowser(options.browser),
  }, 40000)
  // Chromium 会在页面首次绘制后（约 1–2s）再按自己的口径重放一次窗口 bounds，把上面
  // 定好的几何顶掉。开窗是一次性的后台动作，这里在它落定后补两拍；传 stale 让 agent
  // 见到「用户已经在用这个窗」就放手。刻意不带 allowRestore：用户把窗最小化之后，
  // 这几拍绝不能把它复活（那是用户的选择，不是我们该纠正的漂移）。
  // 延迟补拍的 nudge 默认关闭：powerShell 侧 Ensure-Placement 已经覆盖了 Chromium 的
  // 「加载完再重放一次 bounds」那段，而外部补拍会让窗口在用户面前被重新定位/闪一下
  //（实测还会把窗口带成最小化）。需要时用 DSH_PORTAL_NUDGE=1 打开再排查。
  const nudges = [
    { delay: 2200, allowRestore: false },
    { delay: 5200, allowRestore: false },
  ]
  for (const { delay, allowRestore } of process.env.DSH_PORTAL_NUDGE === '1' ? nudges : []) {
    const timer = setTimeout(() => {
      agent.request('move', { key, stale: true, allowRestore }, 8000).catch(() => {})
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
  }
  return { key, hwnd: result.hwnd, pid: result.pid, rect: result.rect, reused: !!result.reused }
}

export async function focusPortalWindow(key = 'default') {
  if (portalDisabled()) return { skipped: true }
  return agent.request('focus', { key }, 8000)
}

export async function closePortalWindow(key = 'default') {
  if (!agent.active) return { closed: false }
  try {
    return await agent.request('close', { key }, 10000)
  } catch {
    return { closed: false }
  }
}

export async function portalWindowState() {
  if (!agent.active) return { windows: [] }
  try {
    return await agent.request('state', {}, 8000)
  } catch {
    return { windows: [] }
  }
}

export async function shutdownPortalAgent() {
  await agent.stop()
}

/** 已经开着就什么都不做，没开才开。 */
export async function ensurePortalWindow(options = {}) {
  const blocked = portalDisabled()
  if (blocked) return { skipped: blocked }
  const key = String(options.key || 'default')
  if (!agent.active) return openPortalWindow(options)
  const state = await portalWindowState()
  const hit = (state.windows || []).find((window) => window.key === key)
  if (hit) {
    if (hit.iconic) {
      try { await agent.request('restore', { key }, 8000) } catch { /* 忽略 */ }
    } else {
      /* 每次"改内容"都会走这里：顺手把置顶位补回来（不动位置/尺寸、不抢焦点）。 */
      try { await agent.request('ping', { key }, 5000) } catch { /* 忽略 */ }
    }
    return { key, hwnd: hit.hwnd, pid: hit.pid, rect: hit.rect, reused: true, alive: true, restored: !!hit.iconic }
  }
  return openPortalWindow(options)
}

/**
 * 服务就绪后的入口：把 services.json 里的 `window` 声明变成一扇窗。
 *
 *   { "id": "ppt-workbench", "url": "http://127.0.0.1:${PORT}", "window": { "title": "PPT 工作台" } }
 *
 * healthUrl 通常是 `.../healthz`，这里去掉健康路径后再开窗，窗口落在服务首页。
 */
export async function openServiceWindow({ id, url, healthUrl, window: decl, path: suffix } = {}) {
  const blocked = portalDisabled()
  if (blocked) return { skipped: blocked }
  const key = String(id || 'service')
  const base = String(url || healthUrl || '').replace(/\/(healthz|health)\/?$/, '')
  if (!base) return { skipped: '声明里没有 url' }
  const target = `${base.replace(/\/+$/, '')}${suffix ? `/${String(suffix).replace(/^\/+/, '')}` : '/'}`
  return openPortalWindow({ key, url: target, ...normalizeWindow(decl) })
}

export async function ensureServiceWindow(options = {}) {
  const blocked = portalDisabled()
  if (blocked) return { skipped: blocked }
  const key = String(options.id || 'service')
  const base = String(options.url || options.healthUrl || '').replace(/\/(healthz|health)\/?$/, '')
  if (!base) return { skipped: '声明里没有 url' }
  const target = `${base.replace(/\/+$/, '')}${options.path ? `/${String(options.path).replace(/^\/+/, '')}` : '/'}`
  return ensurePortalWindow({ key, url: target, ...normalizeWindow(options.window) })
}

/**
 * 记一次端口活动（见 lib/ledger.mjs）。
 *
 * 和开窗解耦：**调用只记账，不弹窗**。DSH 界面的浮动图标读这份台账，
 * 用户点了某个端口才真正开窗（openServiceWindow）。
 */
export { ledgerPath, readLedger, recordActivity, resetLedger, servicePort } from './ledger.mjs'

export async function closeServiceWindow(id) {
  return closePortalWindow(String(id || 'service'))
}
