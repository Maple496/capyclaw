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
