// RSP agent performance benchmark — connects to a RUNNING agent (real ffmpeg +
// SendInput engine) via the workbench RspClient and measures, over a window:
//   - screen frame cadence: fps + interval p50/p90/p99 + jitter
//   - injection round-trip (event -> ack): p50/p90/p99/max
//   - input->frame end-to-end latency (move -> next visible frame)
//   - h264 NAL/byte throughput
//   - server-side /stats (helper exec us, capture fps, dup-skips)
//
// Usage: node scripts/bench.mjs [--seconds 8] [--url http://127.0.0.1:8765] [--token XXX]
// Token defaults to ~/.dsh-rsp-agent/agent.json (the installed plugin's token).

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { RspClient } from '../../rsp/workbench/lib/client.mjs';

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const seconds = Number(arg('seconds', '8'));
const url = arg('url', 'http://127.0.0.1:8765');
let token = arg('token', '');
if (!token) {
  try { token = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh-rsp-agent', 'agent.json'), 'utf8')).token; } catch {}
}
if (!token) { console.error('no token: pass --token or install the plugin first'); process.exit(2); }

const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.floor((p / 100) * s.length));
  return Math.round(s[i] * 100) / 100;
};
const summary = (arr) => arr.length ? { n: arr.length, p50: pct(arr, 50), p90: pct(arr, 90), p99: pct(arr, 99), max: Math.round(Math.max(...arr) * 100) / 100, avg: Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 } : { n: 0 };

const client = new RspClient({ baseUrl: url, token });
await client.connect();
console.log(`connected ${url} logical=${client.hello?.width}x${client.hello?.height} control=${client.controlMode} h264=${client.h264State}`);

// wait for first frame + h264 to settle
await client.waitFrame(Date.now(), 4000).catch(() => null);
await new Promise((r) => setTimeout(r, 800));

const frameTimes = [];
const injectRt = [];
const e2e = [];
let h264Nals = 0, h264Bytes = 0;
let pendingMove = null;
let lastFrameAt = null;

client.on('frame', (f) => {
  const now = performance.now();
  if (lastFrameAt != null) frameTimes.push(now - lastFrameAt);
  lastFrameAt = now;
  if (pendingMove != null) { e2e.push(now - pendingMove); pendingMove = null; }
});
client.on('h264', (nal) => { h264Nals++; h264Bytes += nal.length; });

// warmup motion
const cx = Math.round((client.hello?.width ?? 1920) / 2);
const cy = Math.round((client.hello?.height ?? 1080) / 2);
const move = (ang) => client.sendEvent({ cmd: 'mouse', action: 'move', x: Math.round(cx + 140 * Math.cos(ang)), y: Math.round(cy + 140 * Math.sin(ang)) }).catch(() => {});

console.log(`measuring ${seconds}s (cursor circle to force frame changes)...`);
const t0 = performance.now();
let ang = 0;
const motionTimer = setInterval(async () => {
  ang += 0.35;
  pendingMove = performance.now();
  const s = performance.now();
  await move(ang);
  injectRt.push(performance.now() - s);
}, 33); // ~30 moves/s

await new Promise((r) => setTimeout(r, seconds * 1000));
clearInterval(motionTimer);
await new Promise((r) => setTimeout(r, 200));

const elapsed = (performance.now() - t0) / 1000;
let stats = null;
try { stats = await (await fetch(`${url}/stats?token=${encodeURIComponent(token)}`)).json(); } catch {}

const report = {
  url, seconds: Math.round(elapsed * 10) / 10,
  controlMode: client.controlMode,
  h264State: client.h264State,
  screen: {
    frames: client.frameCount,
    fps: Math.round((frameTimes.length / elapsed) * 10) / 10,
    intervalMs: summary(frameTimes),
  },
  injection: { roundtripMs: summary(injectRt) },
  inputToFrameMs: summary(e2e),
  h264: { nals: h264Nals, bytes: h264Bytes, nalsPerSec: Math.round(h264Nals / elapsed), kbps: Math.round((h264Bytes * 8 / elapsed) / 1000) },
  server: stats ? {
    injectedTotal: stats.injectedTotal,
    inputRoundtripMs: stats.input?.roundtripMs,
    helperExecUs: stats.input?.helperExecUs,
    jpeg: stats.capture?.jpeg,
    h264: stats.capture?.h264,
    encoder: stats.capture?.encoder,
  } : null,
};
console.log(JSON.stringify(report, null, 2));
await client.disconnect();
// Let handles drain naturally; avoid hard process.exit during async teardown
// (Node 25 on Windows can trip a libuv async.c assertion if we exit mid-close).
process.exitCode = 0;
setTimeout(() => process.exit(0), 500).unref();
