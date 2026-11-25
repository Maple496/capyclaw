// RSP/1 §5 event validation — exact mirror of the workbench mock so the agent
// and the controller agree on what is legal. Returns null when valid, else
// { code:'bad_event', message }.

export const KEY_CODES = new Set([
  ...Array.from({ length: 26 }, (_, i) => 'Key' + String.fromCharCode(65 + i)),
  ...Array.from({ length: 10 }, (_, i) => 'Digit' + i),
  'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'Backquote',
  'Enter', 'Tab', 'Space', 'Backspace', 'Escape', 'CapsLock', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
  ...Array.from({ length: 20 }, (_, i) => 'F' + (i + 1)),
  ...Array.from({ length: 10 }, (_, i) => 'Numpad' + i),
  'NumpadDivide', 'NumpadMultiply', 'NumpadSubtract', 'NumpadAdd', 'NumpadEnter', 'NumpadDecimal',
]);

export function validateEvent(ev) {
  if (!ev || typeof ev !== 'object') return { code: 'bad_event', message: 'event must be object' };
  if (ev.cmd === 'mouse') {
    if (!['move', 'down', 'up', 'click', 'scroll'].includes(ev.action)) return { code: 'bad_event', message: 'bad mouse action: ' + ev.action };
    if (ev.action !== 'scroll' && (typeof ev.x !== 'number' || typeof ev.y !== 'number')) return { code: 'bad_event', message: 'mouse x/y required' };
    if (ev.button && !['left', 'right', 'middle'].includes(ev.button)) return { code: 'bad_event', message: 'bad button' };
    return null;
  }
  if (ev.cmd === 'key') {
    if (!['down', 'up'].includes(ev.action)) return { code: 'bad_event', message: 'bad key action' };
    if (!KEY_CODES.has(ev.code)) return { code: 'bad_event', message: 'unknown key code: ' + ev.code };
    return null;
  }
  if (ev.cmd === 'text') {
    if (typeof ev.text !== 'string') return { code: 'bad_event', message: 'text must be string' };
    if (ev.text.length > 4096) return { code: 'bad_event', message: 'text too long' };
    return null;
  }
  if (ev.cmd === 'batch') {
    if (!Array.isArray(ev.events) || ev.events.length < 1 || ev.events.length > 64) return { code: 'bad_event', message: 'batch events must contain 1..64 events' };
    if (JSON.stringify(ev).length > 60000) return { code: 'bad_event', message: 'batch payload exceeds 60KiB' };
    if (ev.moveIntervalMs !== undefined && (!Number.isInteger(ev.moveIntervalMs) || ev.moveIntervalMs < 0 || ev.moveIntervalMs > 100)) return { code: 'bad_event', message: 'batch moveIntervalMs must be an integer in [0,100]' };
    const moves = ev.events.filter((item) => item?.cmd === 'mouse' && item.action === 'move').length;
    if (moves * (ev.moveIntervalMs ?? 0) > 2000) return { code: 'bad_event', message: 'batch pacing duration exceeds 2000ms' };
    for (let i = 0; i < ev.events.length; i++) {
      const item = ev.events[i];
      if (!item || typeof item !== 'object' || item.cmd === 'batch' || item.cmd === 'quality' || item.cmd === 'wake') return { code: 'bad_event', message: `batch event ${i} has unsupported command` };
      const bad = validateEvent(item);
      if (bad) return { code: 'bad_event', message: `batch event ${i}: ${bad.message}` };
    }
    return null;
  }
  if (ev.cmd === 'quality') {
    // Runtime capture re-tune (S1). At least one knob; each bounded so a bad
    // value can't wedge the encoder. Mirrored in workbench/test/mock-server.mjs.
    const ranges = {
      bitrateKbps: [100, 50000],
      h264Fps: [1, 120],
      h264MaxWidth: [320, 7680],
      jpegFps: [1, 120],
      jpegQuality: [1, 31],
      maxWidth: [320, 7680],
    };
    let any = false;
    for (const [k, [lo, hi]] of Object.entries(ranges)) {
      if (ev[k] === undefined) continue;
      any = true;
      if (typeof ev[k] !== 'number' || !Number.isFinite(ev[k]) || ev[k] < lo || ev[k] > hi) {
        return { code: 'bad_event', message: `quality.${k} must be a number in [${lo},${hi}]` };
      }
    }
    if (!any) return { code: 'bad_event', message: 'quality requires at least one knob' };
    return null;
  }
  if (ev.cmd === 'wake') {
    // 强制唤醒（force-wake）：点亮已息屏/睡眠的显示器。可选 holdMs（点亮后保持唤醒
    // 的毫秒数），收敛到 [0,30000]。系统级处理（lib/wake.mjs），不经输入 helper。
    if (ev.holdMs !== undefined && (typeof ev.holdMs !== 'number' || !Number.isFinite(ev.holdMs) || ev.holdMs < 0 || ev.holdMs > 30000)) {
      return { code: 'bad_event', message: 'wake.holdMs must be a number in [0,30000]' };
    }
    return null;
  }
  return { code: 'bad_event', message: 'unknown cmd: ' + ev.cmd };
}

export function tokenOf(req) {
  const u = new URL(req.url, 'http://localhost');
  const q = u.searchParams.get('token');
  if (q) return q;
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1] : null;
}
