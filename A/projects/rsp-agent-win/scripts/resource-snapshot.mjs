// Resource snapshot for a running RSP agent (before/after comparison, goal-ab183ef9).
// Samples agent + ffmpeg children CPU (cores), GPU engine utilization, working set,
// plus channel cadence/gaps from /stats. Usage:
//   node scripts/resource-snapshot.mjs [--port 8798] [--seconds 10] [--label baseline]
// Writes resource-<label>.json and prints a summary line.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const port = Number(arg('port', '8798'));
const seconds = Number(arg('seconds', '10'));
const label = arg('label', 'snapshot');
const url = `http://127.0.0.1:${port}`;
const token = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh-rsp-agent', 'agent.json'), 'utf8')).token;

async function findAgentPid() {
  // owner of the listening port
  const script = `(Get-NetTCPConnection -LocalPort ${port} -State Listen | Select-Object -First 1).OwningProcess`;
  return new Promise((res) => {
    const p = spawn('powershell', ['-NoProfile', '-Command', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', () => {});
    p.on('exit', () => res(parseInt(out.trim(), 10) || null));
  });
}

function sample(agentPid, secs) {
  const script = `
$ap = ${agentPid}
$kids = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$ap" | Where-Object { $_.Name -eq 'ffmpeg.exe' } | ForEach-Object { $_.ProcessId })
$pids = @($ap) + $kids
$cpu0 = (Get-Process -Id $pids -ErrorAction SilentlyContinue | ForEach-Object { $_.TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum
$t0 = Get-Date
$gpu = @{}
try {
  $c = Get-Counter '\\GPU Engine(*)\\Utilization Percentage' -SampleInterval 1 -MaxSamples ${secs} -ErrorAction Stop
  $n = 0
  foreach ($s in $c.CounterSamples) { $n++; foreach ($x in $s) { if ($x.InstanceName -match 'pid_(\\d+)_') { $pp = [int]$Matches[1]; if ($pids -contains $pp) { $eng = 'other'; if ($x.InstanceName -match 'engtype_(\\w+)') { $eng = $Matches[1] }; if (-not $gpu.ContainsKey($eng)) { $gpu[$eng] = 0 }; $gpu[$eng] += $x.CookedValue } } } }
  foreach ($k in @($gpu.Keys)) { $gpu[$k] = [math]::Round($gpu[$k] / [math]::Max(1,$n), 1) }
} catch {}
$t1 = Get-Date
$ps = Get-Process -Id $pids -ErrorAction SilentlyContinue
$cpu1 = ($ps | ForEach-Object { $_.TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum
$ws = ($ps | ForEach-Object { $_.WorkingSet64 } | Measure-Object -Sum).Sum / 1MB
$perPid = @($ps | ForEach-Object { @{ pid = $_.Id; name = $_.ProcessName; wsMB = [math]::Round($_.WorkingSet64/1MB) } })
$secs = ($t1 - $t0).TotalSeconds
$ff = Get-Process -Id $kids -ErrorAction SilentlyContinue
$ffWs = ($ff | ForEach-Object { $_.WorkingSet64 } | Measure-Object -Sum).Sum / 1MB
@{ cpuCores = [math]::Round(($cpu1 - $cpu0) / [math]::Max(0.5,$secs), 2); gpu = $gpu; wsMB = [math]::Round($ws); ffmpegWsMB = [math]::Round($ffWs); ffmpegPids = $kids; perPid = $perPid } | ConvertTo-Json -Compress -Depth 4
`;
  return new Promise((res) => {
    const p = spawn('powershell', ['-NoProfile', '-Command', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', () => {});
    const t = setTimeout(() => { try { p.kill(); } catch {} res(null); }, (secs + 20) * 1000);
    p.on('exit', () => { clearTimeout(t); try { res(JSON.parse(out.trim())); } catch { res(null); } });
  });
}

const agentPid = await findAgentPid();
if (!agentPid) { console.error('no listener on port', port); process.exit(1); }
const stats0 = await (await fetch(`${url}/stats?token=${encodeURIComponent(token)}`)).json();
const res = await sample(agentPid, seconds);
const stats1 = await (await fetch(`${url}/stats?token=${encodeURIComponent(token)}`)).json();
const dt = (stats1.uptimeMs - stats0.uptimeMs) / 1000;
const j = stats1.capture?.jpeg ?? {}, h = stats1.capture?.h264 ?? {};
const report = {
  at: new Date().toISOString(), label, port, agentPid, seconds,
  resources: res,
  channels: {
    jpeg: { fps: j.fps, frames: j.frames, sent: j.sent, dup: j.dup, runningFps: j.runningFps, lastFrameAgeMs: j.lastFrameAgeMs },
    h264: { fps: h.fps, nals: h.nals, bytes: h.bytes, lastFrameAgeMs: h.lastFrameAgeMs },
  },
  delta: { jpegFrames: (j.frames ?? 0) - (stats0.capture?.jpeg?.frames ?? 0), h264Nals: (h.nals ?? 0) - (stats0.capture?.h264?.nals ?? 0), dtSec: +dt.toFixed(1) },
  watchdogRestarts: stats1.capture?.watchdogRestarts ?? 0,
  viewers: stats1.viewers,
  encoder: stats1.capture?.encoder, gpuDirect: stats1.capture?.gpuDirect, source: stats1.capture?.source,
};
fs.writeFileSync(path.join(root, `resource-${label}.json`), JSON.stringify(report, null, 2));
console.log(`[${label}] port=${port} viewers=${report.viewers} encoder=${report.encoder} gpuDirect=${report.gpuDirect}`);
console.log(`  CPU=${res?.cpuCores} cores  WS=${res?.wsMB}MB  GPU=${JSON.stringify(res?.gpu)}`);
console.log(`  jpeg fps=${j.fps} (runningFps=${j.runningFps})  h264 fps=${h.fps}  watchdogRestarts=${report.watchdogRestarts}`);
console.log(`  saved → resource-${label}.json`);