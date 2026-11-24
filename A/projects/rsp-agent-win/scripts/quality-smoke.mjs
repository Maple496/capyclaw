// Isolated live smoke: REAL CaptureEngine (ffmpeg) + stub input on port 8766.
// Validates S1 runtime quality + S2 atomic channel handover with a live h264 viewer:
// frames must keep flowing across the switch (no stall), and the applied snapshot updates.
// Does NOT touch the production SendInput helper (input is a no-op stub).
// Run: node scripts/quality-smoke.mjs
import crypto from 'node:crypto';
import { CaptureEngine } from '../lib/capture.mjs';
import { createAgent } from '../lib/agent.mjs';
import { RspClient } from '../../rsp/workbench/lib/client.mjs';

const PORT = 8766;
const token = crypto.randomBytes(24).toString('base64url');
const logger = { info: (...a) => console.log('[smoke]', ...a), warn: (...a) => console.warn('[smoke]', ...a), error: (...a) => console.error('[smoke]', ...a) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const stubInput = {
  ready: true, screen: { width: 3840, height: 2160, vx: 0, vy: 0, vw: 3840, vh: 2160 },
  async start() { return true; }, async inject() { return { ok: true }; },
  stats() { return { ready: true }; }, stop() {},
};

const capture = new CaptureEngine({ screen: stubInput.screen, logger, watchdogMs: 3000 });
const probe = await capture.start();
console.log('[smoke] ffmpeg=', probe.ffmpeg, 'source=', probe.source, 'encoder=', probe.encoder, 'gpuDirect=', capture.gpuDirect);
if (!probe.ffmpeg) { console.error('[smoke] FAIL: no ffmpeg available'); process.exit(1); }

const agent = createAgent({ token, host: '127.0.0.1', port: PORT, input: stubInput, capture, logger });
const { url } = await agent.start();
console.log('[smoke] listening', url);

const client = new RspClient({ baseUrl: url, token });
let fail = 0;
const check = (cond, msg) => { console.log((cond ? '  PASS ' : '  FAIL ') + msg); if (!cond) fail++; };

try {
  await client.connect();
  check(client.info.features.quality === true, 'info.features.quality=true');
  // wait for h264 to be live and producing NALs
  const t0 = Date.now();
  while ((!client.h264Nals || client.h264Nals < 10) && Date.now() - t0 < 8000) await sleep(50);
  check(client.h264Nals >= 10, `h264 live before switch (nals=${client.h264Nals})`);

  const before = { nals: client.h264Nals, bytes: client.h264Bytes, q: { ...client.info.quality } };
  console.log('[smoke] before:', JSON.stringify(before.q), 'nals=', before.nals);

  // Trigger an atomic h264 re-tune (bitrate + fps + width all change → restart h264).
  const target = { bitrateKbps: before.q.bitrateKbps === 4000 ? 2000 : 4000, h264Fps: 30, h264MaxWidth: 1280 };
  const r = await client.setQuality(target);
  check(r.ok && r.quality.bitrateKbps === target.bitrateKbps, `setQuality applied bitrate=${r.quality?.bitrateKbps}`);
  check(r.quality.h264MaxWidth === 1280, `setQuality applied h264MaxWidth=${r.quality?.h264MaxWidth}`);

  // Watch the live stream across the handover: NALs must keep arriving, no long stall.
  let last = client.h264Nals, lastChange = Date.now(), maxGap = 0;
  const end = Date.now() + 4000;
  while (Date.now() < end) {
    await sleep(100);
    if (client.h264Nals !== last) { const gap = Date.now() - lastChange; if (gap > maxGap) maxGap = gap; last = client.h264Nals; lastChange = Date.now(); }
  }
  const grew = client.h264Nals - before.nals;
  check(grew > 30, `frames kept flowing across switch (nals +${grew} in 4s)`);
  check(maxGap < 1500, `no stall > 1.5s during handover (maxGap=${maxGap}ms)`);
  check(client.h264Bytes > before.bytes, `h264 bytes grew (${before.bytes} → ${client.h264Bytes})`);

  const stats = await (await fetch(`${url}/stats?token=${token}`)).json();
  check(stats.capture.qualityChanges >= 1, `stats.capture.qualityChanges=${stats.capture.qualityChanges}`);
  check(stats.delivery && typeof stats.delivery.h264Terminations === 'number', 'stats.delivery present');
  console.log('[smoke] after quality:', JSON.stringify(client.info.quality));
  console.log('[smoke] capture stats:', JSON.stringify({ qualityChanges: stats.capture.qualityChanges, watchdogRestarts: stats.capture.watchdogRestarts, resumeRebuilds: stats.capture.resumeRebuilds }));
} catch (e) {
  fail++; console.error('[smoke] EXCEPTION', e);
} finally {
  await client.disconnect().catch(() => {});
  await agent.close();
  try { capture.stop(); } catch {}
  await sleep(400); // let ffmpeg child handles drain before exit (avoids win/async.c teardown assert)
}
console.log(fail === 0 ? '[smoke] ALL PASS' : `[smoke] ${fail} FAILURE(S)`);
process.exitCode = fail === 0 ? 0 : 1;
setTimeout(() => process.exit(process.exitCode), 2000).unref?.();