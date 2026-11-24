// Split fan-out probe: ONE ddagrab 4K capture feeds BOTH encoders via filter_complex
// split — JPEG branch hwdownload+scale+mjpeg to stdout, h264 branch stays a D3D11
// texture into h264_mf_hw writing a Windows named pipe. Hypothesis: halves DXGI
// duplication usage (contention resilience) with equal fps/latency and lower CPU.
// FINDING (2026-11-23): split couples both branches to ONE frame clock — the slow
// JPEG branch (hwdownload+scale+mjpeg ~34fps) back-pressures the shared ddagrab and
// caps the h264 branch at the same ~34fps (vs 57fps independent gpuDirect). The
// independent two-process architecture is deliberately better for latency/fps;
// split only wins when both branches are equally fast. Kept as evidence.
// Usage: node scripts/split-probe.mjs [--seconds 10] [--capfps 60]
import { spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

const seconds = Number((process.argv.indexOf('--seconds') >= 0 && process.argv[process.argv.indexOf('--seconds') + 1]) || 10);
const capFps = Number((process.argv.indexOf('--capfps') >= 0 && process.argv[process.argv.indexOf('--capfps') + 1]) || 60);
const pipeName = `\\\\.\\pipe\\rsp-split-${process.pid}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };

// named-pipe server for the h264 branch
const h264Ival = []; let lastH = null, h264Bytes = 0, h264Vcl = 0, h264Buf = Buffer.alloc(0);
// h264 NAL framing with carry: find start codes, NAL type = byte after start code & 0x1f.
let hcarry = Buffer.alloc(0);
const server = net.createServer((sock) => {
  sock.on('data', (d) => {
    h264Bytes += d.length;
    hcarry = hcarry.length ? Buffer.concat([hcarry, d]) : d;
    let i = 0;
    while (i < hcarry.length - 4) {
      const three = hcarry[i] === 0 && hcarry[i + 1] === 0 && hcarry[i + 2] === 1;
      const four = hcarry[i] === 0 && hcarry[i + 1] === 0 && hcarry[i + 2] === 0 && hcarry[i + 3] === 1;
      if (three || four) {
        const off = four ? i + 4 : i + 3;
        if (off < hcarry.length) {
          const t = hcarry[off] & 0x1f;
          if (t === 1 || t === 5) { const now = performance.now(); if (lastH != null) h264Ival.push(now - lastH); lastH = now; h264Vcl++; }
        }
        i = off;
      } else i++;
    }
    hcarry = hcarry.subarray(Math.max(0, i - 4));
    if (hcarry.length > 4 * 1024 * 1024) hcarry = Buffer.alloc(0);
  });
  sock.on('error', () => {});
});
await new Promise((r) => server.listen(pipeName, r));

const filter = [
  `ddagrab=0:framerate=${capFps}:draw_mouse=1,split=2[jraw][hraw]`,
  '[jraw]hwdownload,format=bgra,scale=1280:720,setpts=N/30/TB[jout]',
  '[hraw]setpts=N/60/TB[hou]',
].join(';');
// -re on each output paces muxing to the frame timestamps (ddagrab dup_frames fills
// the 60fps grid); without it both muxers free-run and emit duplicate-dts frames.
const args = [
  '-hide_banner', '-loglevel', 'error', '-y',
  '-fflags', '+genpts', '-init_hw_device', 'd3d11va',
  '-filter_complex', filter,
  '-map', '[jout]', '-fps_mode', 'passthrough', '-pix_fmt', 'yuvj420p', '-c:v', 'mjpeg', '-q:v', '2', '-f', 'image2pipe', 'pipe:1',
  '-map', '[hou]', '-fps_mode', 'passthrough', '-c:v', 'h264_mf', '-hw_encoding', 'true',
  '-b:v', '32000k', '-maxrate', '32000k', '-bufsize', '64000k', '-g', '60', '-bf', '0',
  '-scenario', 'video_conference', '-rate_control', 'u_vbr',
  '-f', 'h264', pipeName,
];
console.log('[split-probe] ffmpeg', args.join(' '));
const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
const jpegIval = []; let lastJ = null, jpegFrames = 0, jpegBytes = 0;
// Proper SOI..EOI extraction with a carry buffer (raw FFD8 scan also hits stuffing
// bytes inside entropy-coded data, inflating counts ~100x).
let jcarry = Buffer.alloc(0), inFrame = false, frameStart = 0;
proc.stdout.on('data', (d) => {
  jpegBytes += d.length;
  jcarry = jcarry.length ? Buffer.concat([jcarry, d]) : d;
  let i = 0;
  while (i < jcarry.length - 1) {
    if (!inFrame) {
      if (jcarry[i] === 0xff && jcarry[i + 1] === 0xd8) { inFrame = true; frameStart = i; i += 2; continue; }
      i++;
    } else {
      if (jcarry[i] === 0xff && jcarry[i + 1] === 0xd9) {
        const now = performance.now(); if (lastJ != null) jpegIval.push(now - lastJ); lastJ = now; jpegFrames++;
        inFrame = false; i += 2; continue;
      }
      i++;
    }
  }
  // keep unprocessed tail (from frameStart if mid-frame, else drop scanned bytes)
  jcarry = inFrame ? jcarry.subarray(frameStart) : Buffer.alloc(0);
  if (jcarry.length > 8 * 1024 * 1024) { jcarry = Buffer.alloc(0); inFrame = false; }
});
let stderr = '';
proc.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 4000) stderr = stderr.slice(-4000); });
proc.on('exit', (c) => { console.log('[split-probe] ffmpeg exited', c); if (stderr) console.log(stderr); });

await sleep(seconds * 1000);
const jFps = jpegFrames / seconds, hFps = h264Vcl / seconds;
console.log(JSON.stringify({
  seconds, jpegFrames, jpegFps: +jFps.toFixed(1), h264Vcl, h264Fps: +hFps.toFixed(1),
  jpegIval: { p50: pct(jpegIval, 50)?.toFixed(1), p99: pct(jpegIval, 99)?.toFixed(1) },
  h264Ival: { p50: pct(h264Ival, 50)?.toFixed(1), p99: pct(h264Ival, 99)?.toFixed(1) },
  jpegGaps200: jpegIval.filter((x) => x > 200).length, h264Gaps200: h264Ival.filter((x) => x > 200).length,
  jpegKBps: Math.round(jpegBytes / seconds / 1024), h264KBps: Math.round(h264Bytes / seconds / 1024),
}, null, 2));
if (stderr) console.log('STDERR tail:', stderr.slice(-1500));
proc.kill(); server.close();
await sleep(500);
process.exit(0);