// @local/rsp-agent-win — Cordis host plugin entry.
// Turns this Windows PC into an RSP/1 controlled-end: a standalone HTTP+WS
// server (default 127.0.0.1:8765) that the RSP workbench can observe and drive.
// Zero runtime dependencies. Token persists in hostDir (same convention as the
// rsp-workbench suite). apply() returns a cleanup that tears everything down.
// Cross-platform single source: lib/platform.mjs routes win32 → pipeline.mjs +
// RspInputHost.exe, darwin → pipeline-darwin.mjs + RspInputHost.darwin (CGEvent).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { InputEngine } from './lib/input.mjs';
import { CaptureEngine } from './lib/capture.mjs';
import { createAgent } from './lib/agent.mjs';
import { DEFAULTS as PIPELINE_DEFAULTS } from './lib/pipeline.mjs';
import { resolvePipeline, resolveInputHelper } from './lib/platform.mjs';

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
    // Pass h264Fps ONLY when the operator pinned it: CaptureEngine treats a non-null
    // h264Fps as explicit and then refuses to lift it to gpuDirectFps (60) after
    // gpuDirect verification. Defaulting here would silently cap gpuDirect at 30.
    h264Fps: config.h264Fps,
    gpuDirectFps: config.gpuDirectFps ?? D.gpuDirectFps,
    bitrateKbps: config.h264?.bitrateKbps ?? config.bitrateKbps ?? D.bitrateKbps,
    jpegQuality: config.jpegQuality ?? D.jpegQuality,
    // Evolutionary-tuner genes (optional; undefined → pipeline defaults).
    gopSeconds: config.gopSeconds ?? config.h264?.gopSeconds,
    bufMult: config.bufMult ?? config.h264?.bufMult,
    mfScenario: config.mfScenario ?? config.h264?.mfScenario,
    mfRateControl: config.mfRateControl ?? config.h264?.mfRateControl,
    jpegIdleFps: config.jpegIdleFps ?? D.jpegIdleFps,
    watchdogMs: config.watchdogMs ?? D.watchdogMs,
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
    const bootAt = Date.now()
    // Platform routing (docs/MACOS-AGENT.md): win32 keeps the original pipeline and
    // staging logic byte-for-byte; darwin swaps in avfoundation + CGEvent helper.
    const platformPipeline = await resolvePipeline({ avfoundationScreenIndex: config.avfoundationScreenIndex });
    if (platformPipeline) {
      capOpts.captureSource = config.captureSource ?? platformPipeline.DEFAULTS.captureSource;
    }

    let inputOpts;
    if (process.platform === 'darwin') {
      const h = resolveInputHelper({ hostDir, libDir: fileURLToPath(new URL('./lib/', import.meta.url)) });
      if (!h.supported) logger.warn('[rsp-agent] ' + h.reason + ' | build: ' + h.buildHint);
      inputOpts = { logger, helper: 'exe', exePath: h.exePath }; // not built → start fails → screen-only, no crash
    } else {
      const stagedExe = stageInputExe(hostDir, logger); // Windows original logic unchanged
      // 未暂存 = 走 PowerShell/原地 exe：workspace 里原地跑的 helper 是 Low 完整性，SendInput 会被
      // UIPI 静默丢弃（每次注入都 ok 但鼠标不动）。必须让这件事看得见，而不是等 AI 猜。
      if (!stagedExe) {
        logger.warn('[rsp-agent-win] input helper 未暂存到 hostDir：若原地 exe 仍存在，注入可能被 UIPI 静默丢弃（返回 ok 但不动）。检查 hostDir 可写与 lib/RspInputHost.exe 是否存在。');
      }
      inputOpts = { logger, helper: config.input?.helper ?? 'auto', exePath: stagedExe ?? undefined };
    }
    input = new InputEngine(inputOpts);
    const inputOk = await input.start();
    if (disposed) { input.stop(); return; }
    if (!inputOk) logger.warn('[rsp-agent-win] input helper not ready; control may be unavailable');

    // S3: keep the machine awake while the agent runs so it stays reachable and the
    // capture pipeline isn't killed by sleep/display-off. ES_CONTINUOUS state lives
    // in the helper thread and clears automatically when the helper exits on stop().
    if (inputOk && config.keepAwake !== false) {
      const pr = await input.setPower('awake');
      if (pr && pr.ok === false) logger.warn('[rsp-agent-win] keepAwake request failed: ' + (pr.error || 'helper rejected'));
    }

    capture = new CaptureEngine({
      ...capOpts,
      pipeline: platformPipeline ?? undefined,
      screen: input.screen,
      resumeGapMs: config.resumeGapMs,
      // After sleep/resume, re-query geometry and re-tune capture if the resolution
      // changed (setScreen atomically restarts live channels only when dims differ).
      onResume: () => { input.refreshScreen().then(() => { capture?.setScreen(input.screen); }).catch(() => {}); },
    });
    const makeAgent = () => createAgent({
      token, host, port, controlEnabled, input, capture, logger,
      serviceVersion: '0.1.0',
      maxWidth: capOpts.maxWidth, jpegFps: capOpts.jpegFps, h264Fps: capOpts.h264Fps,
    });

    // 端口被占（旧实例没退干净 / 宿主重启时新旧重叠）不该直接放弃：
    // 给一段时间重试，避免「宿主起来了但被控端一直不监听」。
    const LISTEN_RETRIES = 15;
    let listen = null;
    for (let attempt = 0; ; attempt++) {
      agent = makeAgent();
      try { listen = await agent.start(); break; } catch (e) {
        try { await agent.close(); } catch { /* 没起来的实例收掉 */ }
        const inUse = e?.code === 'EADDRINUSE' || /EADDRINUSE/i.test(String(e?.message || ''));
        if (!inUse || disposed || attempt >= LISTEN_RETRIES) {
          logger.warn(`[rsp-agent-win] failed to listen on ${host}:${port} — ${e.message}. Another instance may hold the port.`);
          try { input.stop(); capture.stop(); } catch {}
          return;
        }
        logger.warn(`[rsp-agent-win] ${host}:${port} 被占用，2s 后重试（${attempt + 1}/${LISTEN_RETRIES}）：${e.message}`);
        await new Promise((r) => setTimeout(r, 2000));
        if (disposed) return;
      }
    }
    if (disposed) { await agent.close(); return; }
    logger.info(`[rsp-agent-win] RSP/1 agent listening on ${listen.url} | token=${maskToken(token)} | hostDir=${hostDir} | source=${capture.source ?? 'none'} | encoder=${capture.encoder ?? 'none'} | screen=${input.screen.width}x${input.screen.height} | startup=${Date.now() - bootAt}ms`);
  })().catch((e) => logger.warn('[rsp-agent-win] init error: ' + (e?.stack ?? e)));

  return () => {
    disposed = true;
    if (agent) { agent.close().catch(() => {}); }
    else { try { input?.stop(); capture?.stop(); } catch {} }
    logger.info('[rsp-agent-win] stopped');
  };
}
