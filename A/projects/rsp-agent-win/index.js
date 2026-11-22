// @local/rsp-agent-win — Cordis host plugin entry.
// Turns this Windows PC into an RSP/1 controlled-end: a standalone HTTP+WS
// server (default 127.0.0.1:8765) that the RSP workbench can observe and drive.
// Zero runtime dependencies. Token persists in hostDir (same convention as the
// rsp-workbench suite). apply() returns a cleanup that tears everything down.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { InputEngine } from './lib/input.mjs';
import { CaptureEngine } from './lib/capture.mjs';
import { createAgent } from './lib/agent.mjs';
import { DEFAULTS as PIPELINE_DEFAULTS } from './lib/pipeline.mjs';

export const name = 'rsp-agent-win';
export const inject = [];

function maskToken(t) {
  if (!t) return '(none)';
  return t.length <= 8 ? '****' : t.slice(0, 4) + '…' + t.slice(-4);
}

function resolveToken(config, hostDir, logger) {
  if (config.token) return config.token;
  const file = path.join(hostDir, 'agent.json');
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && typeof j.token === 'string' && j.token) return j.token;
  } catch { /* not present yet */ }
  const token = crypto.randomBytes(24).toString('base64url');
  try {
    fs.mkdirSync(hostDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ token, createdAt: new Date().toISOString() }, null, 2));
  } catch (e) {
    logger?.warn?.('[rsp-agent-win] could not persist token: ' + e.message);
  }
  return token;
}

// The bundled input helper lives inside the DSH workspace, whose directories carry
// an inherited "Low Mandatory Level" integrity label. Windows caps a child process's
// integrity at the executable image's mandatory label, so spawning the helper in place
// yields a Low-integrity process whose SendInput is silently dropped by UIPI (every
// injection returns ok but nothing moves). Stage a copy into hostDir — outside the
// sandbox, no Low label — so the helper runs at normal integrity and input actually lands.
function stageInputExe(hostDir, logger) {
  const bundled = fileURLToPath(new URL('./lib/RspInputHost.exe', import.meta.url));
  const staged = path.join(hostDir, 'RspInputHost.exe');
  try {
    if (!fs.existsSync(bundled)) return null; // no compiled exe; InputEngine falls back to PowerShell
    let needCopy = true;
    try {
      const s = fs.statSync(bundled);
      const d = fs.statSync(staged);
      needCopy = d.size !== s.size || d.mtimeMs < s.mtimeMs;
    } catch { /* staged copy missing */ }
    if (needCopy) {
      fs.mkdirSync(hostDir, { recursive: true });
      fs.copyFileSync(bundled, staged);
    }
    return staged;
  } catch (e) {
    logger?.warn?.('[rsp-agent-win] could not stage input exe into hostDir: ' + e.message);
    return null;
  }
}

export function apply(ctx, config = {}) {
  const logger = ctx?.logger ?? console;
  const host = config.host ?? '127.0.0.1';
  const port = config.port ?? 8765;
  const hostDir = config.hostDir ?? path.join(os.homedir(), '.dsh-rsp-agent');
  const token = resolveToken(config, hostDir, logger);

  // Defaults come from lib/pipeline.mjs (single source of truth); config overrides.
  const D = PIPELINE_DEFAULTS;
  const capOpts = {
    captureSource: config.captureSource ?? D.captureSource,
    maxWidth: config.maxWidth ?? D.maxWidth,
    h264MaxWidth: config.h264?.maxWidth ?? config.h264MaxWidth ?? D.h264MaxWidth,
    jpegFps: config.jpegFps ?? D.jpegFps,
    h264Fps: config.h264Fps ?? D.h264Fps,
    bitrateKbps: config.h264?.bitrateKbps ?? config.bitrateKbps ?? D.bitrateKbps,
    jpegQuality: config.jpegQuality ?? D.jpegQuality,
    graceMs: config.graceMs ?? 4000,
    ffmpeg: config.ffmpeg ?? null,
    logger,
  };
  const controlEnabled = config.control?.enabled ?? true;

  let disposed = false;
  let agent = null;
  let input = null;
  let capture = null;

  (async () => {
    const stagedExe = stageInputExe(hostDir, logger);
    input = new InputEngine({ logger, helper: config.input?.helper ?? 'auto', exePath: stagedExe ?? undefined });
    const inputOk = await input.start();
    if (disposed) { input.stop(); return; }
    if (!inputOk) logger.warn('[rsp-agent-win] input helper not ready; control may be unavailable');

    capture = new CaptureEngine({ ...capOpts, screen: input.screen });
    agent = createAgent({
      token, host, port, controlEnabled, input, capture, logger,
      serviceVersion: '0.1.0',
      maxWidth: capOpts.maxWidth, jpegFps: capOpts.jpegFps, h264Fps: capOpts.h264Fps,
    });

    try {
      const { url } = await agent.start();
      if (disposed) { await agent.close(); return; }
      logger.info(`[rsp-agent-win] RSP/1 agent listening on ${url} | token=${maskToken(token)} | hostDir=${hostDir} | source=${capture.source ?? 'none'} | encoder=${capture.encoder ?? 'none'} | screen=${input.screen.width}x${input.screen.height}`);
    } catch (e) {
      logger.warn(`[rsp-agent-win] failed to listen on ${host}:${port} — ${e.message}. Another instance may hold the port.`);
      try { input.stop(); capture.stop(); } catch {}
    }
  })().catch((e) => logger.warn('[rsp-agent-win] init error: ' + (e?.stack ?? e)));

  return () => {
    disposed = true;
    if (agent) { agent.close().catch(() => {}); }
    else { try { input?.stop(); capture?.stop(); } catch {} }
    logger.info('[rsp-agent-win] stopped');
  };
}
