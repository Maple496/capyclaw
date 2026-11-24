// True glass-to-glass + control closed-loop self-loop benchmark (v2, robust).
// Renders a timestamp pattern window (pattern-window.ps1, DPI-aware) on the controlled
// screen, captures via an isolated run-local agent, decodes JPEG frames with a persistent
// ffmpeg pipe, reads the embedded clock blocks, and matches each decoded display-time to
// the nearest frame ARRIVAL (content-time matching — robust to decoder lag / GOP replay).
//   - glass-to-glass latency = arrival - displayedTimestamp  (JPEG channel = AI rsp_screen path)
//   - control closed-loop RTT = click -> square color flip visible in a decoded JPEG frame
//   - h264 cadence/stability from VCL NAL arrivals + true glass-to-glass via a second
//     persistent ffmpeg decoder fed with the Annex-B NAL stream (same readTime/matchLatency)
// Run with the production viewer paused (rsp_disconnect) to avoid 4x 4K-capture contention.
//
// Usage: node scripts/bench-loop.mjs [--seconds 15] [--clicks 15] [--stability 30] [--port 8766] [--encoder h264_mf_hw] [--jpegfps 15]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RspClient } from '../../rsp/workbench/lib/client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const seconds = Number(arg('seconds', '15'));
const clicks = Number(arg('clicks', '15'));
const stability = Number(arg('stability', '30'));
const port = Number(arg('port', '8766'));
const encoder = arg('encoder', '');
const jpegfps = arg('jpegfps', '');
// Tuner genes (forwarded to run-local → buildChannelArgs) for pressure/quality A-B.
const geneFlags = ['bitrate', 'gop', 'bufmult', 'maxwidth', 'jpegq', 'mfscenario', 'mfrate', 'gpudirectfps', 'h264fps', 'jpegidlefps', 'watchdogms'];
const url = `http://127.0.0.1:${port}`;
const token = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh-rsp-agent', 'agent.json'), 'utf8')).token;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DESK_W = 3840, DESK_H = 2160;
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))] * 100) / 100; };
const sum = (a) => a.length ? { n: a.length, p50: pct(a, 50), p90: pct(a, 90), p99: pct(a, 99), max: Math.round(Math.max(...a) * 100) / 100, avg: Math.round(a.reduce((x, y) => x + y, 0) / a.length * 100) / 100 } : { n: 0 };

// preallocated frame assembler (no per-chunk concat of the whole buffer)
function assembler(size, onFrame) {
  let buf = Buffer.allocUnsafe(size), fill = 0;
  return (chunk) => {
    let off = 0;
    while (off < chunk.length) {
      const need = size - fill; const take = Math.min(need, chunk.length - off);
      chunk.copy(buf, fill, off, off + take); fill += take; off += take;
      if (fill === size) { onFrame(buf); fill = 0; } // buf reused; onFrame must read synchronously
    }
  };
}
function readTime(gray, fw, fh) {
  const sx = fw / DESK_W, sy = fh / DESK_H; let v = 0;
  for (let i = 0; i < 32; i++) { const x = Math.round((i * 60 + 30) * sx), y = Math.round(60 * sy); v = v * 2 + (gray[y * fw + x] > 128 ? 1 : 0); }
  return v;
}
function readSquare(gray, fw, fh) { const x = Math.round(1600 * fw / DESK_W), y = Math.round(800 * fh / DESK_H); return gray[y * fw + x] > 128; }
// content-time matching: first arrival >= displayTime (latency < frame interval assumed)
function matchLatency(arrivals, tDisplay) {
  let lo = 0, hi = arrivals.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (arrivals[mid] >= tDisplay) { ans = arrivals[mid]; hi = mid - 1; } else lo = mid + 1; }
  return ans < 0 ? null : ans - tDisplay;
}

function startAgent() {
  const args = [path.join(root, 'scripts', 'run-local.mjs'), '--port', String(port)];
  if (encoder) args.push('--encoder', encoder);
  if (jpegfps) args.push('--jpegfps', jpegfps);
  for (const f of geneFlags) { const v = arg(f, ''); if (v) args.push('--' + f, v); }
  const proc = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  return new Promise((res, rej) => {
    let out = ''; const t = setTimeout(() => rej(new Error('agent timeout\n' + out.slice(-1200))), 40000);
    proc.stdout.on('data', (d) => { out += d; if (out.includes('LISTENING')) { clearTimeout(t); res({ proc, out }); } });
    proc.stderr.on('data', (d) => { out += d; });
    proc.on('exit', (c) => { clearTimeout(t); rej(new Error('agent exit ' + c + '\n' + out.slice(-1200))); });
  });
}
const killTree = (pid) => { try { spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true }); } catch {} };

const epoch = Date.now();
console.log('launching pattern window (epoch=' + epoch + ')...');
const pattern = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'pattern-window.ps1'), '-Epoch', String(epoch)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let patternErr = ''; pattern.stderr.on('data', (d) => { patternErr += d; });
await sleep(4000);
console.log('starting agent...');
const { proc: agent, out: agentLog } = await startAgent();
console.log(agentLog.split('\n').filter((l) => /hwprobe|encoder=|LISTENING/.test(l)).join('\n').replace(/token=\S+/, 'token=***'));
if (patternErr.trim()) console.log('patternErr:', patternErr.slice(-300));

const client = new RspClient({ baseUrl: url, token });
const jpegArrivals = [], h264Arrivals = [];
const jpegLat = [], h264Ival = [], jpegIval = [];
let lastH264At = null, lastJpegAt = null, jpegInvalid = 0;
let lastJpegSquare = false, pending = null, jpegSize = null, dumpedJ = false, shuttingDown = false;

const jpegDec = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-probesize', '32', '-analyzeduration', '0', '-f', 'image2pipe', '-i', 'pipe:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
let decErr = ''; jpegDec.stderr.on('data', (d) => { decErr += d; });
jpegDec.stdin.on('error', () => {}); jpegDec.stdout.on('error', () => {}); jpegDec.on('error', () => {});
let jpegAsm = null;
const onJpegFrame = (gray) => {
  if (!jpegSize) return;
  const fw = jpegSize.w, fh = jpegSize.h;
  const val = readTime(gray, fw, fh); const tDisplay = epoch + val;
  const lat = matchLatency(jpegArrivals, tDisplay);
  const frameArrival = lat != null ? tDisplay + lat : jpegArrivals[jpegArrivals.length - 1];
  if (!dumpedJ) { dumpedJ = true; console.log('DBG jpeg readTime=', val, 'matchedLat=', lat, 'square=', readSquare(gray, fw, fh)); }
  if (lat != null && lat >= -20 && lat < 1500) jpegLat.push(lat); else jpegInvalid++;
  const sq = readSquare(gray, fw, fh); lastJpegSquare = sq;
  if (pending && !pending.jpegDone && sq !== pending.prev) pending.jpegDone = frameArrival - pending.tSend;
};
jpegDec.stdout.on('data', (c) => { if (jpegAsm) jpegAsm(c); });

// Persistent H.264 decoder: NALs (Annex-B, incl. SPS/PPS/IDR head replayed on connect)
// go straight into stdin; decoded gray frames reuse readTime/matchLatency. Frame size is
// read from ffmpeg's stream dump (gpuDirect encodes native 3840x2160; scaled fallback 1920x1080).
const h264Dec = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'info', '-fflags', 'nobuffer', '-flags', 'low_delay', '-probesize', '524288', '-analyzeduration', '0', '-f', 'h264', '-i', 'pipe:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
let h264Err = '', h264Size = null, h264Asm = null, h264Invalid = 0, dumpedH = false;
const h264Lat = [];
const onH264Frame = (gray) => {
  if (!h264Size) return;
  const val = readTime(gray, h264Size.w, h264Size.h); const tDisplay = epoch + val;
  const lat = matchLatency(h264Arrivals, tDisplay);
  if (!dumpedH) { dumpedH = true; console.log('DBG h264 readTime=', val, 'matchedLat=', lat, 'size=', h264Size.w + 'x' + h264Size.h); }
  if (lat != null && lat >= -20 && lat < 1500) h264Lat.push(lat); else h264Invalid++;
};
h264Dec.stderr.on('data', (d) => {
  h264Err += d;
  if (!h264Size) {
    const m = /Video: h264[^\n]*?(\d{2,5})x(\d{2,5})/.exec(h264Err);
    if (m) { h264Size = { w: +m[1], h: +m[2] }; h264Asm = assembler(h264Size.w * h264Size.h, onH264Frame); console.log(`h264 decode ${h264Size.w}x${h264Size.h}`); }
  }
});
h264Dec.stdin.on('error', () => {}); h264Dec.stdout.on('error', () => {}); h264Dec.on('error', () => {});
h264Dec.stdout.on('data', (c) => { if (h264Asm) h264Asm(c); });

// light handlers: timestamp arrival + feed decoder; no heavy work here
client.on('frame', (f) => {
  if (shuttingDown) return;
  const now = Date.now();
  if (lastJpegAt != null) jpegIval.push(now - lastJpegAt); lastJpegAt = now;
  jpegArrivals.push(f.at);
  if (!jpegSize) { jpegSize = { w: f.width, h: f.height }; jpegAsm = assembler(f.width * f.height, onJpegFrame); console.log(`jpeg decode ${f.width}x${f.height}`); }
  try { jpegDec.stdin.write(f.bytes); } catch {}
});
client.on('h264', (nal) => {
  const b = Buffer.isBuffer(nal) ? nal : Buffer.from(nal);
  try { h264Dec.stdin.write(b); } catch {}
  const i = (b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 1) ? 4 : 3;
  const t = b[i] & 0x1f;
  if (t === 1 || t === 5) { const now = Date.now(); if (lastH264At != null) h264Ival.push(now - lastH264At); lastH264At = now; h264Arrivals.push(now); }
});

await client.connect();
await client.waitFrame(Date.now(), 5000).catch(() => null);
await sleep(1000);
console.log(`measuring glass-to-glass ${seconds}s...`);
const mStart = jpegLat.length, mStartH = h264Lat.length;
await sleep(seconds * 1000);
const latWindow = jpegLat.slice(mStart), h264LatWindow = h264Lat.slice(mStartH);
const latReport = { jpeg: sum(latWindow), jpegInvalid, h264: sum(h264LatWindow), h264Invalid, jpegIval: sum(jpegIval), h264Ival: sum(h264Ival), h264VclPerSec: Math.round(h264Arrivals.length / ((seconds + 1))) };
console.log('LATENCY', JSON.stringify(latReport));

console.log(`closed-loop ${clicks} key-toggles (JPEG channel; Space flips square, immune to mouse/DPI/virtual-display)...`);
const clickJpeg = [];
for (let k = 0; k < clicks; k++) {
  await sleep(300);
  const prev = lastJpegSquare;
  pending = { prev, tSend: Date.now(), jpegDone: null };
  await client.sendEvent({ cmd: 'key', action: 'down', code: 'Space' }).catch(() => {});
  await client.sendEvent({ cmd: 'key', action: 'up', code: 'Space' }).catch(() => {});
  const deadline = Date.now() + 2500;
  while (pending.jpegDone == null && Date.now() < deadline) await sleep(5);
  if (pending.jpegDone != null) clickJpeg.push(pending.jpegDone);
  pending = null;
}
const clickReport = { jpeg: sum(clickJpeg) };
console.log('CLOSED-LOOP', JSON.stringify(clickReport));

let stabReport = null;
if (stability > 0) {
  console.log(`stability ${stability}s...`);
  const sj = [], sh = []; let lj = null, lh = null; const buckets = []; let bStart = Date.now(), bj = 0, bh = 0;
  const fj = () => { const n = Date.now(); if (lj != null) sj.push(n - lj); lj = n; bj++; if (n - bStart >= 5000) { buckets.push({ t: Math.round((bStart - epoch) / 1000), jpegFps: +(bj / 5).toFixed(1), h264Fps: +(bh / 5).toFixed(1) }); bStart = n; bj = 0; bh = 0; } };
  const fh = (nal) => { const b = Buffer.from(nal); const i = (b[2] === 1) ? 3 : 4; const t = b[i] & 0x1f; if (t === 1 || t === 5) { const n = Date.now(); if (lh != null) sh.push(n - lh); lh = n; bh++; } };
  client.on('frame', fj); client.on('h264', fh);
  await sleep(stability * 1000);
  client.removeListener('frame', fj); client.removeListener('h264', fh);
  stabReport = { seconds: stability, jpegIval: sum(sj), h264Ival: sum(sh), jpegGapsOver200ms: sj.filter((x) => x > 200).length, h264GapsOver200ms: sh.filter((x) => x > 200).length, fpsBuckets: buckets };
  console.log('STABILITY', JSON.stringify(stabReport));
}

let stats = null; try { stats = await (await fetch(`${url}/stats?token=${encodeURIComponent(token)}`)).json(); } catch {}
const report = { at: new Date().toISOString(), source: stats?.capture?.source, encoder: stats?.capture?.encoder, encoderInfo: stats?.capture?.encoderInfo, gpuScale: stats?.capture?.gpuScale, gpuDirect: stats?.capture?.gpuDirect, h264Fps: stats?.capture?.h264Fps, h264Size, jpegFpsTarget: stats?.capture?.jpeg?.fps, latency: latReport, closedLoop: clickReport, stability: stabReport, server: stats ? { inputRoundtripMs: stats.input?.roundtripMs, helperExecUs: stats.input?.helperExecUs, jpeg: stats.capture?.jpeg, h264: stats.capture?.h264 } : null, decErr: decErr.slice(-300), h264DecErr: h264Err.slice(-300) };
fs.writeFileSync(path.join(root, 'bench-loop-result.json'), JSON.stringify(report, null, 2));
console.log('\n================ LOOP SUMMARY ================');
console.log('source', report.source, 'encoder', report.encoder, 'hardware', report.encoderInfo?.hardware, 'gpuDirect', report.gpuDirect, 'h264Fps', report.h264Fps);
console.log('glass-to-glass JPEG p50/p90/p99 (ms):', latReport.jpeg.p50, latReport.jpeg.p90, latReport.jpeg.p99, 'n=', latReport.jpeg.n, 'invalid', jpegInvalid);
console.log('glass-to-glass H264 p50/p90/p99 (ms):', latReport.h264.p50, latReport.h264.p90, latReport.h264.p99, 'n=', latReport.h264.n, 'invalid', h264Invalid);
console.log('closed-loop JPEG    p50/p90/p99 (ms):', clickReport.jpeg.p50, clickReport.jpeg.p90, clickReport.jpeg.p99, 'n=', clickReport.jpeg.n);
console.log('h264 VCL/s', latReport.h264VclPerSec, 'interval p50/p99', latReport.h264Ival.p50, latReport.h264Ival.p99);
if (stabReport) console.log('stability gaps>200ms jpeg/h264:', stabReport.jpegGapsOver200ms, stabReport.h264GapsOver200ms);
console.log('saved → bench-loop-result.json');

shuttingDown = true;
await client.disconnect();
killTree(agent.pid); killTree(pattern.pid);
try { jpegDec.stdin.end(); jpegDec.kill(); } catch {}
try { h264Dec.stdin.end(); h264Dec.kill(); } catch {}
await sleep(1000);
process.exit(0);