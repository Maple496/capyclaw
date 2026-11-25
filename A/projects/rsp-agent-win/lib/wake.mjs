// RSP/1 强制唤醒（force-wake）：把「已经息屏/睡眠」的被控端屏幕点亮。
//
// 与「防熄屏」(input.setPower('awake') / power 命令) 的本质区别：
//   - 防熄屏 = 阻止系统进入空闲睡眠（macOS PreventUserIdleDisplaySleep / Windows
//     ES_CONTINUOUS|ES_DISPLAY_REQUIRED）。它只能「保持亮」，唤不醒「已经黑」的屏。
//   - 强制唤醒 = 主动声明一次用户活动 / 重置显示空闲计时器，把已息屏的显示器点亮。
//
// 平台手段（系统级，不依赖输入 helper 二进制，旧 helper 也能生效）：
//   - darwin: `caffeinate -u -t <sec>` —— -u 声明 user-activity assertion，立即点亮
//     显示器并保持 <sec> 秒（等价 IOPMAssertionDeclareUserActivity(kIOPMUserActiveLocal)）。
//   - win32 : 一次性 SetThreadExecutionState(ES_SYSTEM_REQUIRED|ES_DISPLAY_REQUIRED)
//     （不带 ES_CONTINUOUS）—— 重置显示/系统空闲计时器并强制显示器点亮。经短命
//     PowerShell P/Invoke 调用，独立于常驻输入 helper（helper 挂了也能唤醒）。
//   - 其它  : 显式不支持，返回 { ok:false }（不猜参数）。
//
// 纯 Node、无 cordis 依赖、可单测：wakeDisplay({ platform, holdMs, logger, spawnImpl })。

import { spawn } from 'node:child_process';

const DEFAULT_HOLD_MS = 2000;
const MAX_HOLD_MS = 30000;
const WIN_WAKE_TIMEOUT_MS = 8000;

/** 把 holdMs 收敛到 [0, MAX_HOLD_MS] 的整数毫秒。 */
export function clampHoldMs(holdMs) {
  if (holdMs == null) return DEFAULT_HOLD_MS;
  const n = Number(holdMs);
  if (!Number.isFinite(n)) return DEFAULT_HOLD_MS;
  return Math.min(MAX_HOLD_MS, Math.max(0, Math.trunc(n)));
}

/**
 * 强制唤醒被控端显示器。返回 { ok, platform, method, holdMs, error? }。
 * @param {object} o
 * @param {string} [o.platform=process.platform]
 * @param {number} [o.holdMs=2000] 点亮后保持唤醒的毫秒数（darwin caffeinate -t）。
 * @param {object} [o.logger]
 * @param {Function} [o.spawnImpl] 注入 child_process.spawn（测试用）。
 */
export async function wakeDisplay(o = {}) {
  const platform = o.platform ?? process.platform;
  const holdMs = clampHoldMs(o.holdMs ?? DEFAULT_HOLD_MS);
  const logger = o.logger ?? console;
  const spawnFn = o.spawnImpl ?? spawn;
  const base = { platform, holdMs };

  if (platform === 'darwin') {
    // caffeinate -u 声明用户活动 → 立即点亮已息屏的显示器；-t 秒后自动释放。
    const seconds = Math.max(1, Math.ceil(holdMs / 1000));
    return new Promise((resolve) => {
      let child;
      try {
        child = spawnFn('caffeinate', ['-u', '-t', String(seconds)], { stdio: 'ignore', detached: true });
      } catch (e) {
        return resolve({ ...base, ok: false, method: 'caffeinate', error: String(e?.message ?? e) });
      }
      let settled = false;
      const done = (r) => { if (!settled) { settled = true; resolve(r); } };
      child.once('spawn', () => { try { child.unref(); } catch {} done({ ...base, ok: true, method: 'caffeinate' }); });
      child.once('error', (e) => done({ ...base, ok: false, method: 'caffeinate', error: String(e?.message ?? e) }));
      // caffeinate 是短命进程；spawn 成功即视为唤醒已发起，不阻塞等待其退出。
      setTimeout(() => done({ ...base, ok: true, method: 'caffeinate' }), 1500).unref?.();
    });
  }

  if (platform === 'win32') {
    // 一次性 SetThreadExecutionState(0x3)：ES_SYSTEM_REQUIRED(1)|ES_DISPLAY_REQUIRED(2)，
    // 不带 ES_CONTINUOUS → 重置空闲计时器并强制显示器点亮（短命进程退出后不影响系统策略）。
    const ps = [
      'Add-Type -Namespace RspWake -Name Native -MemberDefinition',
      "'[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);';",
      '[RspWake.Native]::SetThreadExecutionState(3) | Out-Null',
    ].join(' ');
    return new Promise((resolve) => {
      let child;
      try {
        child = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', windowsHide: true });
      } catch (e) {
        return resolve({ ...base, ok: false, method: 'SetThreadExecutionState', error: String(e?.message ?? e) });
      }
      let settled = false;
      const done = (r) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
      const timer = setTimeout(() => { try { child.kill(); } catch {} done({ ...base, ok: false, method: 'SetThreadExecutionState', error: 'wake timeout' }); }, WIN_WAKE_TIMEOUT_MS);
      timer.unref?.();
      child.once('error', (e) => done({ ...base, ok: false, method: 'SetThreadExecutionState', error: String(e?.message ?? e) }));
      child.once('exit', (code) => done(code === 0
        ? { ...base, ok: true, method: 'SetThreadExecutionState' }
        : { ...base, ok: false, method: 'SetThreadExecutionState', error: `powershell exit ${code}` }));
    });
  }

  logger.warn?.(`[rsp-agent] force-wake unsupported on platform ${platform}`);
  return { ...base, ok: false, method: null, error: `unsupported platform: ${platform}` };
}
