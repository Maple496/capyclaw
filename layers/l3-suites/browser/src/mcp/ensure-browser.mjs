/**
 * 跨平台浏览器内核兜底（单一真源，不为 macOS 分叉）。
 *
 * 背景：安装链走 `pnpm install --ignore-scripts`，会跳过 Playwright 的浏览器下载 postinstall。
 * Windows 有系统 Edge/Chrome 兜底所以常常无感；macOS 全新机器若没装 Chrome、又没手动跑
 * `npx playwright install chromium`，启动候选链就全失败，报「没有浏览器内核」（ENGINE_LAUNCH_FAILED）。
 * Linux 干净系统同理。这里在引擎判明「缺内核」时自动跑一次 `playwright install chromium`，
 * 然后让引擎重试候选链——任何平台开箱即用。
 *
 * 设计：纯函数 + 可注入 spawn/require，便于单测；真实安装只在启动失败且判明缺内核时触发，
 * 每引擎只试一次（autoInstallTried），跨引擎并发共享同一次下载（inflight）。
 * 用 process.execPath（宿主 node）跑 CLI，不依赖 PATH 里有 node/npx；继承 env 使
 * PLAYWRIGHT_BROWSERS_PATH 等设置在「安装」与「启动查找」两侧一致。
 */
import path from 'node:path'

/**
 * 判明「没有浏览器内核」的启动错误（区别于撞 profile 锁 / 启动超时 / 导航失败）。
 * Playwright 缺内核的典型文案：
 *   - "Executable doesn't exist at /path/..."（bundled chromium 未下载）
 *   - "Please run the following command to download new browsers: npx playwright install"
 *   - "Chromium distribution 'chrome' is not found at ..."（channel 找不到系统浏览器）
 * 传入的通常是引擎候选明细串 `${label}: ${msg}`，label 含 chromium/chrome/msedge 字样。
 */
export function isMissingBrowserError(message) {
  const msg = String(message || '')
  if (/Executable doesn't exist/i.test(msg)) return true
  if (/download new browsers/i.test(msg)) return true
  if (/playwright install/i.test(msg)) return true
  if (/distribution\s+'[^']*'\s+is not found/i.test(msg)) return true
  if (/is not found/i.test(msg) && /chromium|chrome|msedge|browser/i.test(msg)) return true
  return false
}

/**
 * 定位 Playwright CLI（install 子命令入口）。优先 require.resolve('<pkg>/cli.js')，
 * 退回 package.json 同目录的 cli.js。patchright 驱动优先 patchright、回落 playwright。
 * 注入 requireFn（createRequire 产物）便于单测；拿不到返回 ''。
 */
export function resolvePlaywrightCli({ driver = '', requireFn } = {}) {
  if (!requireFn || typeof requireFn.resolve !== 'function') return ''
  const names = String(driver || '').toLowerCase() === 'patchright' ? ['patchright', 'playwright'] : ['playwright']
  for (const name of names) {
    try { return requireFn.resolve(`${name}/cli.js`) } catch { /* 换下一种定位 */ }
    try { return path.join(path.dirname(requireFn.resolve(`${name}/package.json`)), 'cli.js') } catch { /* 没装这个包 */ }
  }
  return ''
}

/**
 * 跑 `node cli.js install chromium`。注入 spawnFn 便于单测；真实用 process.execPath。
 * stdout/stderr 收进日志（尾部 4000 字符）并可选 onLog 实时回报；超时强杀。
 * 返回 { ok, code, log, timedOut }。ok 仅在退出码 0 且未超时时为真。
 */
export function installChromium({ cliPath, nodePath = process.execPath, timeoutMs = 600000, onLog, spawnFn, env = process.env } = {}) {
  return new Promise((resolve) => {
    if (!cliPath) {
      resolve({ ok: false, code: -1, log: '未找到 Playwright CLI（playwright/cli.js）', timedOut: false })
      return
    }
    /* 进程执行端口由宿主注入（ctx.os.exec.spawn）：套件不直连 node:child_process。 */
    if (typeof spawnFn !== 'function') {
      resolve({ ok: false, code: -1, log: '进程执行端口缺失（ctx.os.exec.spawn）', timedOut: false })
      return
    }
    let child
    try {
      child = spawnFn(nodePath, [cliPath, 'install', 'chromium'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ok: false, code: -1, log: String(error && error.message || error), timedOut: false })
      return
    }
    const logs = []
    let timedOut = false
    let settled = false
    const finish = (result) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); resolve(result) } }
    const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; try { child.kill('SIGKILL') } catch { /* 已退出 */ } }, timeoutMs) : null
    const collect = (chunk) => {
      const s = String(chunk)
      logs.push(s)
      if (onLog) { try { onLog(s) } catch { /* 日志回报失败不影响安装 */ } }
    }
    if (child.stdout) child.stdout.on('data', collect)
    if (child.stderr) child.stderr.on('data', collect)
    child.on('error', (error) => finish({ ok: false, code: -1, log: String(error && error.message || error), timedOut }))
    child.on('close', (code) => finish({ ok: code === 0 && !timedOut, code: code == null ? -1 : code, log: logs.join('').slice(-4000), timedOut }))
  })
}

/* 跨引擎并发共享同一次下载：relay 每会话一个引擎，两个会话同时首启不该各下一份 Chromium。
   按 cliPath 键控；安装结束（成败皆然）即释放，下次缺内核仍可再试。 */
const inflight = new Map()

/** ensureBrowserInstalled：installChromium 的并发去重包装。 */
export function ensureBrowserInstalled(opts = {}) {
  const key = opts.cliPath || 'default'
  if (inflight.has(key)) return inflight.get(key)
  const p = installChromium(opts).finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

/** 测试用：清空并发缓存。 */
export function _resetInflight() { inflight.clear() }
