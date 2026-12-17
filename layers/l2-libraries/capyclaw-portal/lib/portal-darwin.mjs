/**
 * @capyclaw/portal — macOS 弹窗后端。
 *
 * win32 用常驻 PowerShell 助手（portal-agent.ps1）管窗口；macOS 没有那套 Win32
 * API，这里改用「每扇窗一个独立的 Chromium --app 进程」：detached + unref，窗口
 * 生命周期跟服务页面走，宿主退出不连带杀窗（对齐 win32「关窗不影响服务」的边界）。
 *
 * 与 win32 的能力差异（有意降级，不装作等价）：
 *   - topmost / frameless：Chromium --app 在 macOS 不提供可靠的置顶/去边框控制，
 *     这里按普通 app 窗处理（ping/move 为空操作）。
 *   - iconic/restore：不跟踪最小化态，restore 退化为「把窗带到前台」。
 *   - focus：走 System Events，需要辅助功能权限，失败静默（best-effort）。
 *
 * 对外暴露与 PortalAgent 相同的 request(op, payload) 语义，index.mjs 按平台选用。
 */

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** macOS 上的 Chromium 内核浏览器候选（--app 只需要内核）。 */
export const DARWIN_BROWSERS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  path.join(os.homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
]

export function findDarwinBrowser() {
  for (const candidate of DARWIN_BROWSERS) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch { /* 下一个 */ }
  }
  return null
}

/**
 * 纯几何：把窗口声明摆进屏幕工作区。抽成纯函数便于跨平台单测（不碰 osascript）。
 * @param {{x:number,y:number,width:number,height:number}} screen 屏幕工作区（左上原点）
 * @param {{width:number,height:number,anchor?:string,margin?:number}} decl
 * @returns {{x:number,y:number,width:number,height:number}}
 */
export function computeWindowRect(screen, decl) {
  const margin = Number.isFinite(decl.margin) ? decl.margin : 24
  const width = Math.min(decl.width, screen.width)
  const height = Math.min(decl.height, screen.height)
  let x
  if (decl.anchor === 'left') x = screen.x + margin
  else if (decl.anchor === 'center') x = screen.x + Math.round((screen.width - width) / 2)
  else x = screen.x + screen.width - width - margin // right（默认）
  let y = screen.y + margin
  // 夹进屏幕，避免负坐标/越界（小屏 + 大窗 + 大 margin 的组合）。
  x = Math.max(screen.x, Math.min(x, screen.x + screen.width - width))
  y = Math.max(screen.y, Math.min(y, screen.y + screen.height - height))
  return { x, y, width, height }
}

/** 读主屏工作区；osascript 失败/超时兜底 1440x900（best-effort，不阻断开窗）。 */
function screenBounds() {
  try {
    const r = spawnSync('osascript', ['-e', 'tell application "Finder" to get bounds of window of desktop'], {
      encoding: 'utf8',
      timeout: 4000,
    })
    const nums = String(r.stdout || '').match(/-?\d+/g)
    if (r.status === 0 && nums && nums.length >= 4) {
      const [l, t, rr, b] = nums.slice(0, 4).map(Number)
      if (rr > l && b > t) return { x: l, y: t, width: rr - l, height: b - t }
    }
  } catch { /* 兜底 */ }
  return { x: 0, y: 0, width: 1440, height: 900 }
}

/** 进程是否活着（信号 0 只探测；EPERM=活着但无权限，ESRCH=确死）。 */
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

/** 把某 pid 的进程带到前台（System Events，需辅助功能权限；失败静默）。 */
function focusPid(pid) {
  try {
    spawnSync('osascript', ['-e',
      `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`,
    ], { timeout: 4000, stdio: 'ignore' })
  } catch { /* best-effort */ }
}

/** macOS 弹窗助手：窗口是独立 detached 进程，这里只在内存里记账。 */
export class DarwinPortalAgent {
  constructor() {
    /** @type {Map<string, {pid:number,url:string,rect:object,title:string}>} */
    this.windows = new Map()
  }

  /** 确认 pid 仍是我们起的那个浏览器（命令行带同一 --user-data-dir），防 PID 复用误伤。 */
  ownsProcess(entry) {
    if (!entry || !Number.isInteger(entry.pid) || entry.pid <= 0) return false
    if (!entry.userDataDir) return false
    try {
      const out = spawnSync('ps', ['-p', String(entry.pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 })
      if (out.status !== 0) return false
      return String(out.stdout || '').includes(`--user-data-dir=${entry.userDataDir}`)
    } catch {
      return false
    }
  }

  /** 与 PortalAgent.active 对齐：有没有我们管的窗。 */
  get active() { return this.windows.size > 0 }

  /** 宿主退出钩子：窗口是 detached 的，留给用户/服务，不连带杀。 */
  dispose() { /* no-op */ }

  async stop() { /* no-op：主动关停也不杀用户的窗 */ }

  /** 剪掉已死的 pid，保持账本干净。 */
  prune() {
    for (const [key, entry] of this.windows) {
      if (!alive(entry.pid)) this.windows.delete(key)
    }
  }

  /**
   * 与 PortalAgent.request 同语义（op + payload），但在进程内直接完成，无 IPC。
   * @returns {Promise<object>}
   */
  async request(op, payload = {}) {
    const key = String(payload.key || 'default')
    switch (op) {
      case 'open': {
        const existing = this.windows.get(key)
        if (existing && alive(existing.pid)) {
          if (payload.activate !== false && this.ownsProcess(existing)) focusPid(existing.pid)
          return { ok: true, hwnd: existing.pid, pid: existing.pid, rect: existing.rect, reused: true }
        }
        const exe = payload.browser || findDarwinBrowser()
        if (!exe) return { ok: false, error: '没有找到 Chrome/Edge/Chromium' }
        const rect = computeWindowRect(screenBounds(), {
          width: payload.w, height: payload.h, anchor: payload.anchor, margin: payload.margin,
        })
        const userDataDir = String(payload.profile ?? '')
        const child = spawn(exe, [
          `--app=${payload.url}`,
          `--user-data-dir=${userDataDir}`,
          `--window-size=${rect.width},${rect.height}`,
          `--window-position=${rect.x},${rect.y}`,
          '--no-first-run',
          '--no-default-browser-check',
        ], { detached: true, stdio: 'ignore' })
        child.on('error', () => { /* 起不来就记账失败，下面 alive 会剪掉 */ })
        child.unref()
        this.windows.set(key, { pid: child.pid, url: payload.url, rect, title: payload.title, userDataDir })
        return { ok: true, hwnd: child.pid, pid: child.pid, rect, reused: false }
      }
      case 'focus': {
        const entry = this.windows.get(key)
        if (entry && alive(entry.pid) && this.ownsProcess(entry)) focusPid(entry.pid)
        return { ok: true, key }
      }
      case 'close': {
        const entry = this.windows.get(key)
        this.windows.delete(key)
        if (!entry || !alive(entry.pid)) return { closed: false }
        if (!this.ownsProcess(entry)) return { closed: false }
        try { process.kill(entry.pid, 'SIGTERM') } catch { /* 已退出 */ }
        return { closed: true }
      }
      case 'state': {
        this.prune()
        return {
          windows: [...this.windows.entries()].map(([k, entry]) => ({
            key: k, pid: entry.pid, hwnd: entry.pid, rect: entry.rect, iconic: false,
          })),
        }
      }
      case 'restore': {
        // macOS 不跟踪最小化态：退化为带到前台。
        const entry = this.windows.get(key)
        if (entry && alive(entry.pid) && this.ownsProcess(entry)) focusPid(entry.pid)
        return { ok: true, key }
      }
      case 'ping':
      case 'move':
        // topmost/重定位在 macOS 无可靠对应：空操作（nudge 默认也是关的）。
        return { ok: true, key }
      case 'shutdown':
        // 不杀用户的窗；只清账本。
        this.windows.clear()
        return { ok: true }
      default:
        return { ok: false, error: `未知操作 ${op}` }
    }
  }
}
