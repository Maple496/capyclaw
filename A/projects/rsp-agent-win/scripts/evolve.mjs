// Evolutionary search v2 — resource-aware (user m01556 minimal resources + m01586 GA).
// Explores capture/encode/resource genes; each genome evaluated on an ISOLATED
// run-local agent (port 8766) with the timestamp pattern window. Measures TRUE
// glass-to-glass latency for BOTH channels (persistent decoders + content-time
// matching), cadence, drop gaps, AND agent CPU/GPU/memory (sampled mid-window).
// Fitness rewards low latency + high fps + zero drops + LOW resource usage.
//
// Usage: node scripts/evolve.mjs [--pop 8] [--gens 5] [--measure 6] [--seed 1] [--out evolve-result-v2.json]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RspClient } from '../../rsp/workbench/lib/client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const POP = Number(arg('pop', '8'));
const GENS = Number(arg('gens', '5'));
const MEASURE = Number(arg('measure', '6'));
const PORT = Number(arg('port', '8766'));
const OUT = arg('out', 'evolve-result-v2.json');
let seed = Number(arg('seed', '1'));
const url = `http://127.0.0.1:${PORT}`;
const token = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh-rsp-agent', 'agent.json'), 'utf8')).token;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DESK_W = 3840, DESK_H = 2160;
function rng() { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
const pick = (a) => a[Math.floor(rng() * a.length)];
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };

// ---- genome space (v2 adds resource/stability genes) ----
const SPACE = {
  jpegFps: [15, 30, 60],
  jpegIdleFps: [0, 5, 10, 15, 30],       // 0=disabled; >0 = JPEG tier while h264 watched
  maxWidth: [1280, 1600, 1920],
  jpegQuality: [2, 3, 4, 5, 6],
  bitrateKbps: [2000, 4000, 6000, 8000],
  gopSeconds: [0.5, 1, 2, 4],
  bufMult: [0.5, 1, 2],
  mfScenario: ['display_remoting', 'video_conference', 'live_streaming'],
  mfRateControl: ['cbr', 'ld_vbr', 'u_vbr'],
  gpuDirectFps: [30, 60],
  watchdogMs: [0, 3000],
};
const GENES = Object.keys(SPACE);
function randomGenome() { const g = {}; for (const k of GENES) g[k] = pick(SPACE[k]); return g; }
function mutate(g) { const c = { ...g }; const n = 1 + Math.floor(rng() * 2); for (let i = 0; i < n; i++) { const k = pick(GENES); c[k] = pick(SPACE[k]); } return c; }
function crossover(a, b) { const c = {}; for (const k of GENES) c[k] = rng() < 0.5 ? a[k] : b[k]; return c; }
const gkey = (g) => GENES.map((k) => g[k]).join('|');

// ---- isolated agent + pattern ----
function startAgent(g) {
  const args = [path.join(root, 'scripts', 'run-local.mjs'), '--port', String(PORT),
    '--jpegfps', String(g.jpegFps), '--jpegidlefps', String(g.jpegIdleFps),
    '--maxwidth', String(g.maxWidth), '--jpegq', String(g.jpegQuality),
    '--bitrate', String(g.bitrateKbps), '--gop', String(g.gopSeconds), '--bufmult', String(g.bufMult),
    '--mfscenario', g.mfScenario, '--mfrate', g.mfRateControl,
    '--gpudirectfps', String(g.gpuDirectFps), '--watchdogms', String(g.watchdogMs)];
  const proc = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  return new Promise((res, rej) => {
    let out = ''; const t = setTimeout(() => rej(new Error('agent timeout\n' + out.slice(-800))), 40000);
    proc.stdout.on('data', (d) => { out += d; if (out.includes('LISTENING')) { clearTimeout(t); res({ proc, out }); } });
    proc.stderr.on('data', (d) => { out += d; });
    proc.on('exit', (c) => { clearTimeout(t); rej(new Error('agent exit ' + c + '\n' + out.slice(-800))); });
  });
}
const killTree = (pid) => { try { spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true }); } catch {} };

// One pwsh call: agent+ffmpeg-children CPU at t0/t1 around a 2-sample GPU counter,
// plus working-set. Returns {cpuCores, gpu:{...}, wsMB}. Steady-state representative.
function sampleResources(agentPid) {
  const script = `
$ap = ${agentPid}
$kids = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$ap" | Where-Object { $_.Name -eq 'ffmpeg.exe' } | ForEach-Object { $_.ProcessId })
$cap = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$ap" | Where-Object { $_.Name -eq 'ffmpeg.exe' -and $_.CommandLine -match 'ddagrab' } | ForEach-Object { $_.ProcessId })
$pids = @($ap) + $kids
$cpu0 = (Get-Process -Id $pids -ErrorAction SilentlyContinue | ForEach-Object { $_.TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum
$cap0 = (Get-Process -Id $cap -ErrorAction SilentlyContinue | ForEach-Object { $_.TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum
$t0 = Get-Date
$gpu = @{}
try {
  $c = Get-Counter '\\GPU Engine(*)\\Utilization Percentage' -SampleInterval 1 -MaxSamples 2 -ErrorAction Stop
  $n = 0
  foreach ($s in $c.CounterSamples) { $n++; foreach ($x in $s) { if ($x.InstanceName -match 'pid_(\\d+)_') { $pp = [int]$Matches[1]; if ($pids -contains $pp) { $eng = 'other'; if ($x.InstanceName -match 'engtype_(\\w+)') { $eng = $Matches[1] }; if (-not $gpu.ContainsKey($eng)) { $gpu[$eng] = 0 }; $gpu[$eng] += $x.CookedValue } } } }
  foreach ($k in @($gpu.Keys)) { $gpu[$k] = [math]::Round($gpu[$k] / [math]::Max(1,$n), 1) }
} catch {}
$t1 = Get-Date
$ps = Get-Process -Id $pids -ErrorAction SilentlyContinue
$cpu1 = ($ps | ForEach-Object { $_.TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum
$cap1 = (Get-Process -Id $cap -ErrorAction SilentlyContinue | ForEach-Object { $_.TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum
$ws = ($ps | ForEach-Object { $_.WorkingSet64 } | Measure-Object -Sum).Sum / 1MB
$secs = ($t1 - $t0).TotalSeconds
@{ cpuCores = [math]::Round(($cpu1 - $cpu0) / [math]::Max(0.5,$secs), 2); captureCores = [math]::Round(($cap1 - $cap0) / [math]::Max(0.5,$secs), 2); gpu = $gpu; wsMB = [math]::Round($ws) } | ConvertTo-Json -Compress -Depth 4
`;
  return new Promise((res) => {
    const p = spawn('powershell', ['-NoProfile', '-Command', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', () => {});
    const t = setTimeout(() => { try { p.kill(); } catch {} res(null); }, 20000);
    p.on('exit', () => { clearTimeout(t); try { res(JSON.parse(out.trim())); } catch { res(null); } });
  });
}

function assembler(size, onFrame) {
  let buf = Buffer.allocUnsafe(size), fill = 0;
  return (chunk) => { let off = 0; while (off < chunk.length) { const need = size - fill, take = Math.min(need, chunk.length - off); chunk.copy(buf, fill, off, off + take); fill += take; off += take; if (fill === size) { onFrame(buf); fill = 0; } } };
}
function readTime(gray, fw, fh) { const sx = fw / DESK_W, sy = fh / DESK_H; let v = 0; for (let i = 0; i < 32; i++) { const x = Math.round((i * 60 + 30) * sx), y = Math.round(60 * sy); v = v * 2 + (gray[y * fw + x] > 128 ? 1 : 0); } return v; }
function matchLatency(arrivals, tDisplay) { let lo = 0, hi = arrivals.length - 1, ans = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (arrivals[mid] >= tDisplay) { ans = arrivals[mid]; hi = mid - 1; } else lo = mid + 1; } return ans < 0 ? null : ans - tDisplay; }

async function evaluate(g, epoch) {
  let agent = null, client = null, jpegDec = null, h264Dec = null;
  const m = { lat: [], hlat: [], jpegIval: [], h264Ival: [], h264Vcl: 0, jpegFrames: 0 };
  try {
    ({ proc: agent } = await startAgent(g));
    client = new RspClient({ baseUrl: url, token });
    const jpegArrivals = [], h264Arrivals = [];
    let lastJ = null, lastH = null, jpegSize = null, asm = null, h264Size = null, hasm = null, shut = false;
    jpegDec = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-probesize', '32', '-analyzeduration', '0', '-f', 'image2pipe', '-i', 'pipe:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    jpegDec.stdin.on('error', () => {}); jpegDec.stdout.on('error', () => {}); jpegDec.on('error', () => {}); jpegDec.stderr.on('data', () => {});
    const onFrame = (gray) => { if (!jpegSize) return; const lat = matchLatency(jpegArrivals, epoch + readTime(gray, jpegSize.w, jpegSize.h)); if (lat != null && lat >= -20 && lat < 1500) m.lat.push(lat); };
    jpegDec.stdout.on('data', (c) => { if (asm) asm(c); });
    h264Dec = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'info', '-fflags', 'nobuffer', '-flags', 'low_delay', '-probesize', '524288', '-analyzeduration', '0', '-f', 'h264', '-i', 'pipe:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let hErr = '';
    h264Dec.stderr.on('data', (d) => { hErr += d; if (!h264Size) { const mm = /Video: h264[^\n]*?(\d{2,5})x(\d{2,5})/.exec(hErr); if (mm) { h264Size = { w: +mm[1], h: +mm[2] }; hasm = assembler(h264Size.w * h264Size.h, onHFrame); } } });
    const onHFrame = (gray) => { if (!h264Size) return; const lat = matchLatency(h264Arrivals, epoch + readTime(gray, h264Size.w, h264Size.h)); if (lat != null && lat >= -20 && lat < 1500) m.hlat.push(lat); };
    h264Dec.stdin.on('error', () => {}); h264Dec.stdout.on('error', () => {}); h264Dec.on('error', () => {});
    h264Dec.stdout.on('data', (c) => { if (hasm) hasm(c); });
    client.on('frame', (f) => { if (shut) return; const now = Date.now(); if (lastJ != null) m.jpegIval.push(now - lastJ); lastJ = now; jpegArrivals.push(f.at); m.jpegFrames++; if (!jpegSize) { jpegSize = { w: f.width, h: f.height }; asm = assembler(f.width * f.height, onFrame); } try { jpegDec.stdin.write(f.bytes); } catch {} });
    client.on('h264', (nal) => { if (shut) return; const b = Buffer.isBuffer(nal) ? nal : Buffer.from(nal); try { h264Dec.stdin.write(b); } catch {} const i = (b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 1) ? 4 : 3; const t = b[i] & 0x1f; if (t === 1 || t === 5) { const now = Date.now(); if (lastH != null) m.h264Ival.push(now - lastH); lastH = now; h264Arrivals.push(now); m.h264Vcl++; } });
    await client.connect();
    await client.waitFrame(Date.now(), 5000).catch(() => null);
    await sleep(800);
    const start = m.lat.length, hstart = m.hlat.length, vclStart = m.h264Vcl, jStart = m.jpegFrames;
    await sleep(Math.max(1, MEASURE - 3) * 1000);
    const res = await sampleResources(agent.pid);   // ~2.5s mid-window
    await sleep(1000);
    shut = true;
    let stats = null; try { stats = await (await fetch(`${url}/stats?token=${encodeURIComponent(token)}`)).json(); } catch {}
    const latW = m.lat.slice(start), hlatW = m.hlat.slice(hstart);
    const jpegFps = (m.jpegFrames - jStart) / MEASURE;
    const h264Fps = (m.h264Vcl - vclStart) / MEASURE;
    const jpegGaps = m.jpegIval.filter((x) => x > 200).length;
    const h264Gaps = m.h264Ival.filter((x) => x > 200).length;
    const gpu = res?.gpu ?? {};
    const metrics = {
      latP50: pct(latW, 50), latP99: pct(latW, 99), latN: latW.length,
      h264P50: pct(hlatW, 50), h264P99: pct(hlatW, 99), h264N: hlatW.length,
      jpegFps: +jpegFps.toFixed(1), h264Fps: +h264Fps.toFixed(1),
      jpegIvalP50: pct(m.jpegIval, 50), h264IvalP50: pct(m.h264Ival, 50), h264IvalP99: pct(m.h264Ival, 99),
      jpegGaps, h264Gaps,
      cpuCores: res?.cpuCores ?? null, captureCores: res?.captureCores ?? null, wsMB: res?.wsMB ?? null,
      gpuEncode: gpu.VideoEncode ?? 0, gpu3d: gpu['3D'] ?? 0, gpuTotal: Object.values(gpu).reduce((a, b) => a + b, 0),
      watchdogRestarts: stats?.capture?.watchdogRestarts ?? 0, jpegRunningFps: stats?.capture?.jpeg?.runningFps ?? null,
    };
    metrics.fitness = fitness(metrics, g);
    return metrics;
  } catch (e) {
    return { error: String(e.message || e).slice(0, 200), fitness: -1e9 };
  } finally {
    try { if (client) await client.disconnect(); } catch {}
    if (agent) killTree(agent.pid);
    try { if (jpegDec) { jpegDec.stdin.end(); jpegDec.kill(); } } catch {}
    try { if (h264Dec) { h264Dec.stdin.end(); h264Dec.kill(); } } catch {}
    await sleep(700);
  }
}

// ---- fitness v2: latency + fps + zero drops + LOW resources (m01556/m01586) ----
function fitness(m, g) {
  if (m.error || m.h264P50 == null) return -1e9;
  const hScore = 600 / (m.h264P50 + 6);                    // 11ms→35.3 (primary viewer path)
  const hTail = m.h264P99 != null ? 200 / (m.h264P99 + 15) : 0;
  let jScore = m.latP50 != null ? 200 / (m.latP50 + 15) : 0; // AI-observation path, lighter weight
  if (m.latP50 != null && m.latP50 > 200) jScore -= 30;      // idle tier too stale for AI
  const fpsScore = (Math.min(m.h264Fps, 60) / 60) * 30 + (Math.min(m.jpegFps, 30) / 30) * 10;
  const gaps = (m.jpegGaps || 0) + (m.h264Gaps || 0);
  let stabScore = gaps === 0 ? 35 : Math.max(-80, 35 - gaps * 25);
  stabScore -= (m.watchdogRestarts || 0) * 10;               // stalls that needed self-heal
  // item8: penalize CAPTURE compute (ddagrab ffmpeg children) specifically, at the
  // same magnitude as the latency terms, so the tuner evolves toward lower load.
  const cores = m.captureCores != null ? m.captureCores : m.cpuCores;
  const cpuScore = cores != null ? 60 / (cores + 0.6) : 0;   // 2.1 cores→22 ; 0.3→67
  const gpuScore = 20 / ((m.gpuTotal || 0) / 100 + 0.4);
  const memScore = m.wsMB != null ? 10 / (m.wsMB / 100 + 0.5) : 0;
  const qualityBonus = (g.jpegQuality <= 4 ? 4 : 0) + (g.maxWidth >= 1600 ? 3 : 0);
  return +(hScore + hTail + jScore + fpsScore + stabScore + cpuScore + gpuScore + memScore + qualityBonus).toFixed(2);
}

// ---- main evolutionary loop ----
const epoch = Date.now();
console.log(`[evolve2] launching pattern window (epoch=${epoch})...`);
const pattern = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'pattern-window.ps1'), '-Epoch', String(epoch)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
pattern.stderr.on('data', () => {});
await sleep(4000);

let population = [];
const seen = new Map();
const history = [];
async function evalCached(g) { const k = gkey(g); if (seen.has(k)) return seen.get(k); const m = await evaluate(g, epoch); seen.set(k, m); return m; }
const line = (tag, p) => `  [${tag}] fit=${p.m.fitness} h264=${p.m.h264P50}/${p.m.h264P99}ms@${p.m.h264Fps}fps jpeg=${p.m.latP50}ms@${p.m.jpegFps}fps cpu=${p.m.cpuCores}c gpu=${p.m.gpuTotal}% gaps=${(p.m.jpegGaps||0)+(p.m.h264Gaps||0)} wd=${p.m.watchdogRestarts}`;

console.log(`[evolve2] gen 0: random population ${POP}`);
for (let i = 0; i < POP; i++) { const g = randomGenome(); const m = await evalCached(g); population.push({ g, m }); console.log(line(`0.${i}`, population[i]) + '\n         ' + gkey(g)); }

for (let gen = 1; gen <= GENS; gen++) {
  population.sort((a, b) => b.m.fitness - a.m.fitness);
  history.push({ gen: gen - 1, best: population[0].m.fitness, bestGenome: population[0].g, bestMetrics: population[0].m });
  const elite = population.slice(0, Math.max(2, Math.floor(POP / 4)));
  const next = elite.map((e) => ({ g: e.g, m: e.m }));
  while (next.length < POP) {
    const pa = pick(elite).g, pb = pick(elite).g;
    let child = rng() < 0.7 ? crossover(pa, pb) : { ...pa };
    if (rng() < 0.8) child = mutate(child);
    const m = await evalCached(child);
    next.push({ g: child, m });
  }
  population = next;
  population.sort((a, b) => b.m.fitness - a.m.fitness);
  console.log(`[evolve2] gen ${gen}:`); console.log(line('best', population[0])); console.log('         genome ' + gkey(population[0].g));
}

population.sort((a, b) => b.m.fitness - a.m.fitness);
const best = population[0];
history.push({ gen: GENS, best: best.m.fitness, bestGenome: best.g, bestMetrics: best.m });
const result = { at: new Date().toISOString(), version: 2, config: { POP, GENS, MEASURE, seed: Number(arg('seed', '1')) }, best: { genome: best.g, metrics: best.m }, top5: population.slice(0, 5).map((p) => ({ genome: p.g, metrics: p.m })), history, evaluated: seen.size };
fs.writeFileSync(path.join(root, OUT), JSON.stringify(result, null, 2));
console.log('\n================ EVOLUTION v2 BEST ================');
console.log('fitness', best.m.fitness);
console.log('genome', JSON.stringify(best.g));
console.log('metrics', JSON.stringify(best.m));
console.log('evaluated', seen.size, 'unique genomes; saved →', OUT);
killTree(pattern.pid);
process.exit(0);