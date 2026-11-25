// bench-loop 的 CPU 采样包装器：bench 期间每 2s 快照 ffmpeg 进程 CPU 秒，
// 按命令行分类（含 ddagrab = 被控端采集/编码通道；其余 = bench 解码器等），
// 结束时输出每类持续核数（ΔCPU÷Δ墙钟），补齐 evolve/bench 缺失的算力指标。
// 用法：node scripts/bench-with-cpu.mjs [bench-loop 的全部参数透传]
//   例：node scripts/bench-with-cpu.mjs --seconds 15 --clicks 15 --stability 30 --jpegfps 15
// 判定基线（2026-11-23 分析）：旧 bundle capture ≈1.9 核；降载目标 capture 总核数 ↓≥30%，
//   且 glass-to-glass p99 回归 ≤10ms、30s >200ms 间隙 = 0。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const tag = `rsp-cpu-${process.pid}`;
const jsonl = path.join(os.tmpdir(), `${tag}.jsonl`);
const stopFile = path.join(os.tmpdir(), `${tag}.stop`);
const ps1 = path.join(os.tmpdir(), `${tag}.ps1`);
fs.writeFileSync(ps1, [
  '$stop=$args[0]; $out=$args[1]',
  'while(-not (Test-Path $stop)){',
  '  $t=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
  '  Get-CimInstance Win32_Process -Filter "Name=\'ffmpeg.exe\'" | ForEach-Object {',
  '    $cpu=$null; try{ $cpu=(Get-Process -Id $_.ProcessId -ErrorAction Stop).CPU }catch{}',
  '    if($cpu -ne $null){',
  '      $cls= if($_.CommandLine -match \'ddagrab\'){\'capture\'}else{\'other\'}',
  '      @{t=$t;id=$_.ProcessId;cpu=$cpu;cls=$cls} | ConvertTo-Json -Compress | Add-Content -Path $out',
  '    }',
  '  }',
  '  Start-Sleep -Milliseconds 2000',
  '}',
].join('\n'), 'utf8');

// pwsh may not be on PATH (host shell is PS5.1); allow override to powershell.
const sampler = spawn(process.env.RSP_PS || 'pwsh', ['-NoProfile', '-File', ps1, stopFile, jsonl], { stdio: 'ignore', windowsHide: true });
const t0 = Date.now();
const bench = spawn(process.execPath, [path.join(here, 'bench-loop.mjs'), ...process.argv.slice(2)], { cwd: root, stdio: 'inherit', windowsHide: true });
const code = await new Promise((res) => bench.on('exit', (c) => res(c ?? 1)));
const wall = (Date.now() - t0) / 1000;
fs.writeFileSync(stopFile, '1');
await new Promise((res) => sampler.on('exit', res));

// 聚合：每进程首末样本 ⇒ 持续核数；按类求和
const byId = new Map();
if (fs.existsSync(jsonl)) {
  for (const line of fs.readFileSync(jsonl, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let s; try { s = JSON.parse(line) } catch { continue }
    const arr = byId.get(s.id) || [];
    arr.push(s); byId.set(s.id, arr);
  }
}
const cores = { capture: 0, other: 0 };
const rows = [];
for (const [id, arr] of byId) {
  arr.sort((a, b) => a.t - b.t);
  const a = arr[0], b = arr[arr.length - 1];
  const dt = (b.t - a.t) / 1000;
  if (dt < 4) continue; // 采样窗太短不算
  const c = (b.cpu - a.cpu) / dt;
  cores[b.cls] += c;
  rows.push({ id, cls: b.cls, cores: Math.round(c * 100) / 100, spanSec: Math.round(dt) });
}
console.log('\n[bench-with-cpu] wall=' + wall.toFixed(1) + 's benchExit=' + code);
console.log('[bench-with-cpu] per-process:', JSON.stringify(rows));
console.log('[bench-with-cpu] sustained cores: capture=' + cores.capture.toFixed(2) + ' other=' + cores.other.toFixed(2));
console.log('[bench-with-cpu] 判定：capture 核数对比旧 bundle ≈1.9 应 ↓≥30%；p99 回归 ≤10ms；>200ms 间隙 = 0');
for (const f of [jsonl, stopFile, ps1]) { try { fs.unlinkSync(f) } catch { /* ignore */ } }
process.exit(code);
