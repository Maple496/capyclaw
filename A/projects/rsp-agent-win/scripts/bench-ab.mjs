// A/B self-loop benchmark: spawns an ISOLATED run-local agent on a scratch port,
// measures screen cadence + injection RTT + input→frame + h264 throughput, then
// kills the whole process tree (taskkill /T) so no orphan ffmpeg confounds the
// next run. Compares a forced baseline encoder vs the auto-sensed hardware path.
//
// Usage: node scripts/bench-ab.mjs [--seconds 12] [--port 8766] [--baseline libx264]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RspClient } from '../../rsp/workbench/lib/client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
function arg(name, def) { const i = process.argv.indexOf('--' + name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def; }
const seconds = Number(arg('seconds', '12'));
const port = Number(arg('port', '8766'));
const baselineEnc = arg('baseline', 'libx264');
const url = `http://127.0.0.1:${port}`;
const token = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh-rsp-agent', 'agent.json'), 'utf8')).token;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] * 100) / 100; };
const summary = (arr) => arr.length ? { n: arr.length, p50: pct(arr, 50), p90: pct(arr, 90), p99: pct(arr, 99), max: Math.round(Math.max(...arr) * 100) / 100, avg: Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 } : { n: 0 };

function startAgent(encoder) {
  const args = [path.join(root, 'scripts', 'run-local.mjs'), '--port', String(port)];
  if (encoder) args.push('--encoder', encoder);
  const proc = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  return new Promise((resolve, reject) => {
    let out = '';
    const t = setTimeout(() => reject(new Error('agent start timeout:\n' + out.slice(-1500))), 40000);
    proc.stdout.on('data', (d) => { out += d; if (out.includes('LISTENING')) { clearTimeout(t); resolve({ proc, log: out }); } });
    proc.stderr.on('data', (d) => { out += d; });
    proc.on('exit', (c) => { clearTimeout(t); reject(new Error('agent exited ' + c + ':\n' + out.slice(-1500))); });
  });
}
function killTree(pid) { try { spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true }); } catch {} }

async function measure(label) {
  const client = new RspClient({ baseUrl: url, token });
  await client.connect();
  await client.waitFrame(Date.now(), 5000).catch(() => null);
  await sleep(1000); // let h264 settle
  const frameTimes = [], injectRt = [], e2e = [];
  let h264Nals = 0, h264Bytes = 0, pendingMove = null, lastFrameAt = null;
  client.on('frame', () => { const now = performance.now(); if (lastFrameAt != null) frameTimes.push(now - lastFrameAt); lastFrameAt = now; if (pendingMove != null) { e2e.push(now - pendingMove); pendingMove = null; } });
  client.on('h264', (nal) => { h264Nals++; h264Bytes += nal.length; });
  const cx = Math.round((client.hello?.width ?? 1920) / 2), cy = Math.round((client.hello?.height ?? 1080) / 2);
  let ang = 0;
  const t0 = performance.now();
  const timer = setInterval(async () => { ang += 0.35; pendingMove = performance.now(); const s = performance.now(); await client.sendEvent({ cmd: 'mouse', action: 'move', x: Math.round(cx + 140 * Math.cos(ang)), y: Math.round(cy + 140 * Math.sin(ang)) }).catch(() => {}); injectRt.push(performance.now() - s); }, 33);
  await sleep(seconds * 1000);
  clearInterval(timer);
  await sleep(250);
  const elapsed = (performance.now() - t0) / 1000;
  let stats = null; try { stats = await (await fetch(`${url}/stats?token=${encodeURIComponent(token)}`)).json(); } catch {}
  const report = {
    label, seconds: Math.round(elapsed * 10) / 10, controlMode: client.controlMode, h264State: client.h264State,
    encoder: stats?.capture?.encoder, gpuScale: stats?.capture?.gpuScale, encoderInfo: stats?.capture?.encoderInfo,
    screen: { frames: client.frameCount, fps: Math.round((frameTimes.length / elapsed) * 10) / 10, intervalMs: summary(frameTimes) },
    injection: { roundtripMs: summary(injectRt) },
    inputToFrameMs: summary(e2e),
    h264: { nals: h264Nals, nalsPerSec: Math.round(h264Nals / elapsed), kbps: Math.round((h264Bytes * 8 / elapsed) / 1000) },
    server: stats ? { injectedTotal: stats.injectedTotal, inputRoundtripMs: stats.input?.roundtripMs, helperExecUs: stats.input?.helperExecUs, jpeg: stats.capture?.jpeg, h264: stats.capture?.h264 } : null,
  };
  await client.disconnect();
  return report;
}

async function runOnce(label, encoder) {
  console.log(`\n########## ${label} (encoder=${encoder ?? 'auto'}) ##########`);
  const { proc, log } = await startAgent(encoder);
  console.log(log.split('\n').filter((l) => /hwprobe|input ready|capture ffmpeg|LISTENING/.test(l)).join('\n').replace(/token=\S+/, 'token=***'));
  await sleep(500);
  let report;
  try { report = await measure(label); } finally { killTree(proc.pid); await sleep(1500); }
  console.log(JSON.stringify(report, null, 2));
  return report;
}

const baseline = await runOnce('BASELINE', baselineEnc);
await sleep(1000);
const optimized = await runOnce('OPTIMIZED', null);

console.log('\n================ A/B SUMMARY ================');
const row = (k, b, o) => console.log(`${k.padEnd(26)} baseline=${String(b).padEnd(12)} optimized=${o}`);
row('encoder', baseline.encoder, optimized.encoder);
row('hardware', baseline.encoderInfo?.hardware, optimized.encoderInfo?.hardware);
row('jpeg fps', baseline.screen.fps, optimized.screen.fps);
row('jpeg interval p50 (ms)', baseline.screen.intervalMs.p50, optimized.screen.intervalMs.p50);
row('jpeg interval p99 (ms)', baseline.screen.intervalMs.p99, optimized.screen.intervalMs.p99);
row('inject RTT p50 (ms)', baseline.injection.roundtripMs.p50, optimized.injection.roundtripMs.p50);
row('inject RTT p99 (ms)', baseline.injection.roundtripMs.p99, optimized.injection.roundtripMs.p99);
row('input→frame p50 (ms)', baseline.inputToFrameMs.p50, optimized.inputToFrameMs.p50);
row('input→frame p99 (ms)', baseline.inputToFrameMs.p99, optimized.inputToFrameMs.p99);
row('h264 NAL/s', baseline.h264.nalsPerSec, optimized.h264.nalsPerSec);
row('h264 kbps', baseline.h264.kbps, optimized.h264.kbps);
row('helper exec p50 (us)', baseline.server?.helperExecUs?.p50, optimized.server?.helperExecUs?.p50);
fs.writeFileSync(path.join(root, 'bench-ab-result.json'), JSON.stringify({ baseline, optimized, at: new Date().toISOString() }, null, 2));
console.log('\nsaved → bench-ab-result.json');
process.exit(0);