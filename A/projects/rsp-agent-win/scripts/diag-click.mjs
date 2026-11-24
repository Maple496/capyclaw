// Diagnostic: does an injected click toggle the pattern-window square?
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RspClient } from '../../rsp/workbench/lib/client.mjs';
const here = path.dirname(fileURLToPath(import.meta.url)); const root = path.resolve(here, '..');
const port = 8766, url = `http://127.0.0.1:${port}`;
const token = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh-rsp-agent', 'agent.json'), 'utf8')).token;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DESK_W = 3840, DESK_H = 2160;
const epoch = Date.now();
const pattern = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'pattern-window.ps1'), '-Epoch', String(epoch)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
pattern.stderr.on('data', () => {});
const agent = spawn(process.execPath, [path.join(root, 'scripts', 'run-local.mjs'), '--port', String(port), '--jpegidlefps', '0', '--jpegfps', '60'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
await new Promise((res, rej) => { let o = ''; const t = setTimeout(() => rej(new Error('timeout ' + o.slice(-400))), 30000); agent.stdout.on('data', (d) => { o += d; if (o.includes('LISTENING')) { clearTimeout(t); res(); } }); agent.on('exit', (c) => { clearTimeout(t); rej(new Error('exit ' + c)); }); });
await sleep(2500);
const client = new RspClient({ baseUrl: url, token });
let size = null, asm = null, frames = 0;
const dec = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-probesize', '32', '-analyzeduration', '0', '-f', 'image2pipe', '-i', 'pipe:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
dec.stdin.on('error', () => {}); dec.stdout.on('error', () => {}); dec.stderr.on('data', () => {});
const readSquare = (g, fw, fh) => { const x = Math.round(1600 * fw / DESK_W), y = Math.round(800 * fh / DESK_H); return g[y * fw + x] > 128; };
const samples = [];
const onFrame = (g) => { const fw = size.w, fh = size.h; const sq = readSquare(g, fw, fh); const px = g[Math.round(800 * fh / DESK_H) * fw + Math.round(1600 * fw / DESK_W)]; samples.push({ t: Date.now() - epoch, sq, px }); };
dec.stdout.on('data', (c) => { if (asm) asm(c); });
client.on('frame', (f) => { if (!size) { size = { w: f.width, h: f.height }; const need = size.w * size.h; let buf = Buffer.allocUnsafe(need), fill = 0; asm = (chunk) => { let off = 0; while (off < chunk.length) { const take = Math.min(need - fill, chunk.length - off); chunk.copy(buf, fill, off, off + take); fill += take; off += take; if (fill === need) { onFrame(buf); fill = 0; } } }; } try { dec.stdin.write(f.bytes); } catch {} });
await client.connect();
await sleep(1200);
console.log('BEFORE click: last 5 square samples', JSON.stringify(samples.slice(-5)));
const before = samples.length;
await client.sendEvent({ cmd: 'mouse', action: 'move', x: 1600, y: 800 });
await sleep(80);
await client.sendEvent({ cmd: 'mouse', action: 'click', x: 1600, y: 800, button: 'left' });
await sleep(1500);
console.log('AFTER click: samples', JSON.stringify(samples.slice(before, before + 12)));
const flipped = samples.slice(before).some((s) => s.sq !== samples[before - 1]?.sq);
console.log('FLIPPED=', flipped, 'totalFrames=', samples.length);
try { await client.disconnect(); } catch {}
try { dec.stdin.end(); dec.kill(); } catch {}
for (const pid of [agent.pid, pattern.pid]) { try { spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true }); } catch {} }
process.exit(0);