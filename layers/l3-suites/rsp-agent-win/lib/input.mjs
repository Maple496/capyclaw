// Node side of the input engine: spawns the persistent PowerShell SendInput
// helper, correlates request/response by id, measures injection latency, and
// exposes a small inject() API. Tracks screen geometry reported by the helper.
//
// Usage:
//   const eng = new InputEngine({ logger });
//   await eng.start();            // resolves when helper prints hello
//   eng.screen                    // { width, height, vx, vy, vw, vh }
//   await eng.inject({ cmd:'mouse', action:'move', x:100, y:200 });
//   eng.stats()                   // latency percentiles + counts
//   eng.stop();

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HELPER_PATH = fileURLToPath(new URL('./input-helper.ps1', import.meta.url));
// 唯一一份编译好的 helper（批处理/节流模式由启动参数决定，不再靠不同 exe 区分）。
const EXE_PATH = fileURLToPath(new URL('./RspInputHost.exe', import.meta.url));

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

export class InputEngine {
  constructor(opts = {}) {
    this.logger = opts.logger ?? console;
    this.powershell = opts.powershell ?? 'powershell.exe';
    this.helperPath = opts.helperPath ?? HELPER_PATH;
    // helper: 'auto' (compiled exe when present, else PowerShell), 'exe', 'powershell'
    this.helperMode = opts.helper ?? 'auto';
    this.exePath = opts.exePath ?? EXE_PATH;
    this.helperKind = null;
    this.proc = null;
    this.ready = false;
    this.screen = { width: 1920, height: 1080, vx: 0, vy: 0, vw: 1920, vh: 1080 };
    this._readyPromise = null;
    this._resolveReady = null;
    this._pending = new Map();
    this._nextId = 1;
    this._samples = [];        // round-trip ms ring buffer
    this._helperUs = [];       // helper internal exec us
    this._maxSamples = 500;
    this.count = 0;
    this.errors = 0;
    this._stderrTail = [];
    this._stopped = false;
    this._requestTimeoutMs = opts.requestTimeoutMs ?? 5000;
  }

  start() {
    if (this._readyPromise) return this._readyPromise;
    this._readyPromise = new Promise((resolve) => { this._resolveReady = resolve; });
    this._spawn();
    return this._readyPromise;
  }

  _spawn() {
    const useExe = this.helperMode === 'exe' || (this.helperMode === 'auto' && existsSync(this.exePath));
    this.helperKind = useExe ? 'exe' : 'powershell';
    const proc = useExe
      ? spawn(this.exePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      : spawn(this.powershell, [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.helperPath,
        ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;

    proc.on('error', (err) => {
      this.logger?.warn?.('[rsp-agent] input helper spawn error: ' + err.message);
      // Compiled helper failed to launch (e.g. missing .NET): fall back once.
      if (useExe && this.helperMode === 'auto' && !this._stopped) {
        this.logger?.warn?.('[rsp-agent] falling back to PowerShell input helper');
        this.helperMode = 'powershell';
        this._readyPromise = null;
        this.start();
        return;
      }
      this.ready = false;
      this._resolveReady?.(false);
    });

    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => this._onLine(line));

    proc.stderr.on('data', (d) => {
      const s = d.toString();
      this._stderrTail.push(s);
      if (this._stderrTail.length > 20) this._stderrTail.shift();
    });

    proc.on('exit', (code, signal) => {
      this.ready = false;
      this._rl?.close?.();
      // Reject any in-flight requests.
      for (const [, p] of this._pending) { p.reject(new Error('input helper exited')); }
      this._pending.clear();
      if (!this._stopped) {
        this.logger?.warn?.(`[rsp-agent] input helper exited (code=${code} signal=${signal}); restarting in 1s`);
        setTimeout(() => { if (!this._stopped) { this._readyPromise = null; this.start(); } }, 1000).unref?.();
      }
      this._resolveReady?.(false);
    });
  }

  _onLine(line) {
    line = line.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.kind === 'hello') {
      this.screen = {
        width: msg.width, height: msg.height,
        vx: msg.vx ?? 0, vy: msg.vy ?? 0, vw: msg.vw ?? msg.width, vh: msg.vh ?? msg.height,
      };
      this.ready = true;
      this._resolveReady?.(true);
      return;
    }
    if (msg.id != null && this._pending.has(msg.id)) {
      const p = this._pending.get(msg.id);
      this._pending.delete(msg.id);
      clearTimeout(p.timer);
      const roundtripMs = performance.now() - p.t0;
      this._pushSample(roundtripMs);
      if (typeof msg.us === 'number') {
        this._helperUs.push(msg.us);
        if (this._helperUs.length > this._maxSamples) this._helperUs.shift();
      }
      p.resolve({ ok: msg.ok !== false, us: msg.us ?? 0, roundtripMs, ...(msg.batch ? { batch: msg.batch } : {}), ...(msg.error ? { helperError: msg.error } : {}) });
    }
  }

  _pushSample(ms) {
    this._samples.push(ms);
    if (this._samples.length > this._maxSamples) this._samples.shift();
  }

  // S3: keep the machine awake while a viewer is connected. 'awake' asserts
  // ES_SYSTEM_REQUIRED|ES_DISPLAY_REQUIRED (no sleep, no display-off); 'allow'
  // clears back to ES_CONTINUOUS so normal power policy resumes. Fire-and-forget
  // safe; the helper is a persistent process so the state sticks until changed.
  setPower(mode) { return this.inject({ cmd: 'power', mode: mode === 'allow' ? 'allow' : 'awake' }); }

  // S3: re-query screen geometry (the helper re-emits a hello line, which _onLine
  // folds into this.screen). Used after sleep/resume or a remote resolution change.
  refreshScreen() { return this.inject({ cmd: 'screen' }); }

  injectBatch(events, options = {}) {
    return this.inject({ cmd: 'batch', events, ...(options.moveIntervalMs ? { moveIntervalMs: options.moveIntervalMs } : {}) }, { wait: true });
  }

  // Inject one RSP event. Returns { ok, us, roundtripMs }. wait=false fires and
  // forgets (used for §5.5 release-on-close where we must not block teardown).
  inject(ev, { wait = true } = {}) {
    if (!this.ready || !this.proc || !this.proc.stdin.writable) {
      this.errors++;
      return wait ? Promise.resolve({ ok: false, us: 0, roundtripMs: 0, error: 'engine not ready' }) : undefined;
    }
    const id = this._nextId++;
    const payload = JSON.stringify({ ...ev, id });
    this.count++;
    if (!wait) {
      try { this.proc.stdin.write(payload + '\n'); } catch { this.errors++; }
      return undefined;
    }
    return new Promise((resolve) => {
      const t0 = performance.now();
      const timer = setTimeout(() => {
        if (this._pending.has(id)) {
          this._pending.delete(id);
          this.errors++;
          resolve({ ok: false, us: 0, roundtripMs: performance.now() - t0, error: 'timeout' });
        }
      }, this._requestTimeoutMs);
      timer.unref?.();
      this._pending.set(id, { resolve, reject: () => resolve({ ok: false, error: 'exited' }), t0, timer });
      try { this.proc.stdin.write(payload + '\n'); }
      catch { this._pending.delete(id); clearTimeout(timer); this.errors++; resolve({ ok: false, error: 'write failed' }); }
    });
  }

  stats() {
    const sorted = [...this._samples].sort((a, b) => a - b);
    const usSorted = [...this._helperUs].sort((a, b) => a - b);
    const avg = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
    return {
      ready: this.ready,
      helper: this.helperKind,
      count: this.count,
      errors: this.errors,
      pending: this._pending.size,
      roundtripMs: {
        p50: +percentile(sorted, 50).toFixed(2),
        p90: +percentile(sorted, 90).toFixed(2),
        p99: +percentile(sorted, 99).toFixed(2),
        max: sorted.length ? +sorted[sorted.length - 1].toFixed(2) : 0,
        avg: +avg(sorted).toFixed(2),
        samples: sorted.length,
      },
      helperExecUs: { avg: Math.round(avg(usSorted)), p90: Math.round(percentile(usSorted, 90)), samples: usSorted.length },
      screen: this.screen,
      stderrTail: this._stderrTail.slice(-3).join('').slice(-400),
    };
  }

  stop() {
    this._stopped = true;
    this.ready = false;
    try { this.proc?.stdin?.end(); } catch {}
    try { this.proc?.kill(); } catch {}
    this.proc = null;
  }
}
