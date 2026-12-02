// Standalone real-engine runner (no DSH): starts InputEngine + CaptureEngine +
// agent on a port, for cold-smoke testing and benchmarking before/without install.
// Usage: node scripts/run-local.mjs [--port 8765]
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { InputEngine } from '../lib/input.mjs';
import { CaptureEngine } from '../lib/capture.mjs';
import { createAgent } from '../lib/agent.mjs';

function arg(name, def) { const i = process.argv.indexOf('--' + name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def; }
const port = Number(arg('port', '8765'));
const hostDir = path.join(os.homedir(), '.dsh-rsp-agent');
fs.mkdirSync(hostDir, { recursive: true });
const tokenFile = path.join(hostDir, 'agent.json');
let token;
try { token = JSON.parse(fs.readFileSync(tokenFile, 'utf8')).token; } catch {}
if (!token) { token = crypto.randomBytes(24).toString('base64url'); fs.writeFileSync(tokenFile, JSON.stringify({ token, createdAt: new Date().toISOString() }, null, 2)); }

const logger = { info: (...a) => console.log('[agent]', ...a), warn: (...a) => console.warn('[agent]', ...a) };
const input = new InputEngine({ logger, helper: arg('helper', 'auto'), exePath: arg('helper-exe', undefined) });
const ready = await input.start();
console.log('[local] input ready=', ready, 'helper=', input.helperKind, 'screen=', JSON.stringify(input.screen));
const num = (n) => { const v = arg(n, undefined); return v == null ? undefined : Number(v); };
const str = (n) => arg(n, undefined);
const capture = new CaptureEngine({
  screen: input.screen, logger,
  captureSource: str('source'), forceEncoder: str('encoder'),
  jpegFps: num('jpegfps'), h264Fps: num('h264fps'), gpuDirectFps: num('gpudirectfps'),
  bitrateKbps: num('bitrate'), jpegQuality: num('jpegq'),
  maxWidth: num('maxwidth'), h264MaxWidth: num('h264maxwidth'),
  gopSeconds: num('gop'), bufMult: num('bufmult'),
  mfScenario: str('mfscenario'), mfRateControl: str('mfrate'),
  jpegIdleFps: num('jpegidlefps'), watchdogMs: num('watchdogms'),
});
const probe = await capture.start();
console.log('[local] capture ffmpeg=', probe.ffmpeg, 'source=', probe.source, 'encoder=', probe.encoder);
const agent = createAgent({ token, host: '127.0.0.1', port, input, capture, logger });
const { url } = await agent.start();
console.log(`[local] LISTENING ${url} token=${token}`);

const shutdown = async () => { console.log('[local] shutting down'); await agent.close(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
