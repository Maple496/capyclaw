// Minimal JPEG-cadence probe: pattern window + isolated run-local agent,
// RspClient with NO decoding — isolates capture/delivery fps from decode cost.
// Usage: node scripts/bench-jpeg-cadence.mjs [--jpegfps 30] [--seconds 10] [--noh264]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RspClient } from '../../rsp/workbench/lib/client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const jpegfps = arg('jpegfps', '30');
const seconds = Number(arg('seconds', '10'));
const noh264 = process.argv.includes('--noh264');
const mouse = process.argv.includes('--mouse'); // animate via 60/s cursor moves instead of pattern window
const port = 8766;
const url = `http://127.0.0.1:${port}`;
const token = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh-rsp-agent', 'agent.json'), 'utf8')).token;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const killTree = (pid) => { try { spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true }); } catch {} };

const pattern = mouse ? null : spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'pattern-window.ps1'), '-Epoch', String(Date.now())], { stdio: 'ignore', windowsHide: true });
await sleep(2500);
const agent = spawn(process.execPath, [path.join(here, 'run-local.mjs'), '--port', String(port), '--jpegfps', jpegfps], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
await new Promise((res, rej) => { let out = ''; const t = setTimeout(() => rej(new Error('start timeout ' + out.slice(-800))), 30000); agent.stdout.on('data', (d) => { out += d; if (out.includes('LISTENING')) { clearTimeout(t); res(); } }); agent.on('exit', (c) => rej(new Error('exit ' + c))); });

const client = new RspClient({ baseUrl: url, token });
if (noh264) client._openH264 = () => { client.h264State = 'unsupported'; };
await client.connect();
await sleep(1500);
const iv = []; let last = null, n = 0;
const onFrame = () => { const now = performance.now(); if (last != null) iv.push(now - last); last = now; n++; };
client.on('frame', onFrame);
let mover = null;
let injected = 0, injectFail = 0;
if (mouse) {
  const cx = 1920, cy = 1080; let ang = 0;
  mover = setInterval(() => { ang += 0.2; client.sendEvent({ cmd: 'mouse', action: 'move', x: Math.round(cx + 300 * Math.cos(ang)), y: Math.round(cy + 300 * Math.sin(ang)) }).then(() => { injected++; }).catch(() => { injectFail++; }); }, 16);
}
await sleep(seconds * 1000);
if (mover) clearInterval(mover);
client.removeListener('frame', onFrame);
let stats = null; try { stats = await (await fetch(`${url}/stats?token=${encodeURIComponent(token)}`)).json(); } catch {}
const s = [...iv].sort((a, b) => a - b);
const pct = (p) => s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))] * 10) / 10 : null;
console.log(JSON.stringify({
  jpegfpsTarget: Number(jpegfps), noh264, mouse, seconds,
  arrival: { frames: n, fps: Math.round(n / seconds * 10) / 10, intervalP50: pct(50), intervalP99: pct(99) },
  injected, injectFail,
  serverJpeg: stats?.capture?.jpeg, serverH264: stats?.capture?.h264 ? { fps: stats.capture.h264.fps, running: stats.capture.h264.running } : null,
}, null, 2));
await client.disconnect();
killTree(agent.pid); if (pattern) killTree(pattern.pid);
await sleep(1200);
process.exit(0);