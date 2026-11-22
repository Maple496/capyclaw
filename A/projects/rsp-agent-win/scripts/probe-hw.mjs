// Standalone hardware-channel probe runner (no agent, no capture lifecycle).
// Usage: node scripts/probe-hw.mjs [--reprobe] [--width 1920] [--fps 30]
// Prints the evidence-based selection + full probe table; writes the cache.
import { resolveFfmpeg } from '../lib/pipeline.mjs';
import { selectHardware } from '../lib/hwprobe.mjs';

function arg(name, def) { const i = process.argv.indexOf('--' + name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def; }
const logger = { info: (...a) => console.log(...a), warn: (...a) => console.warn(...a) };
const ffmpeg = await resolveFfmpeg(null, logger);
if (!ffmpeg) { console.error('ffmpeg not found'); process.exit(2); }
const sel = await selectHardware({
  ffmpeg, logger,
  screen: { width: 3840, height: 2160 },
  maxWidth: Number(arg('width', '1920')),
  fps: Number(arg('fps', '30')),
  reprobe: process.argv.includes('--reprobe'),
});
console.log('\n=== SELECTION ===');
console.log(JSON.stringify({ encoder: sel.encoder, hardware: sel.hardware, gpuScale: sel.gpuScale, idleFps: sel.idleFps, msPerFrame: sel.msPerFrame, gpus: sel.gpus }, null, 2));
console.log('\n=== PROBE TABLE ===');
for (const p of sel.probes ?? []) console.log(`${p.encoder.padEnd(14)} ok=${p.ok} ${p.msPerFrame ?? '-'}ms/f idle=${p.idleFps ?? '-'}fps ${p.ok ? '' : (p.stderr || '').split('\n')[0]}`);
process.exit(0);