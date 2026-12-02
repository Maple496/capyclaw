// lib/platform.mjs — platform router for the RSP agent (SINGLE SOURCE, cross-platform).
//
// One agent, platform-specific backends chosen at apply() time:
//   win32  → lib/pipeline.mjs        (ddagrab/gdigrab + nvenc/amf/qsv/MF)   + RspInputHost.exe / input-helper.ps1
//   darwin → lib/pipeline-darwin.mjs (avfoundation + h264_videotoolbox)     + RspInputHost.darwin (CGEvent)
//   other  → win32 pipeline shape is NOT assumed; capture stays unavailable
//            until a backend lands (explicit error, never silent Windows args).
//
// Design rules (same philosophy as caption-map's cross-platform single source):
// - No forked package. Both backends implement the SAME injected interfaces
//   (capture.mjs `pipeline`, input.mjs helper JSON-line protocol), so capture.mjs,
//   input.mjs, agent.mjs, protocol.mjs stay platform-neutral and unchanged.
// - This module is pure routing: it imports the darwin pipeline lazily ONLY on
//   darwin, so a Windows install never parses avfoundation code paths (and a
//   missing Swift helper binary degrades to a clear error, not a crash).
// - WIP-safe: additive file. index.js wiring is a 3-line patch documented in
//   docs/MACOS-AGENT.md, applied after the in-flight capture/perf WIP lands.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const SUPPORTED_PLATFORMS = ['win32', 'darwin'];

/**
 * Resolve the capture pipeline for this platform.
 * @param {object} [opts] { platform = process.platform, avfoundationScreenIndex }
 * @returns {Promise<object|null>} injected pipeline interface, or null when the
 *   platform has no capture backend yet (host should report capture unavailable).
 */
export async function resolvePipeline(opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform === 'darwin') {
    const mod = await import('./pipeline-darwin.mjs');
    return mod.createDarwinPipeline({ avfoundationScreenIndex: opts.avfoundationScreenIndex });
  }
  if (platform === 'win32') {
    const mod = await import('./pipeline.mjs');
    return mod.default ?? mod.pipeline;
  }
  return null; // linux etc.: backend not yet implemented — explicit, not guessed
}

/**
 * Resolve platform DEFAULTS without importing the whole backend eagerly.
 * Mirrors resolvePipeline but returns only the config defaults object.
 */
export async function resolveDefaults(opts = {}) {
  const p = await resolvePipeline(opts);
  return p?.DEFAULTS ?? null;
}

/**
 * Describe how to launch the input helper on this platform.
 * Consumed by index.js when constructing InputEngine (see MACOS-AGENT.md patch):
 *   win32:  existing stageInputExe → helper:'exe', exePath:staged exe (auto→ps1 fallback unchanged)
 *   darwin: helper:'exe', exePath:<built RspInputHost.darwin>; NO powershell fallback
 *           (helperMode 'exe' already disables it in input.mjs).
 * @returns {{supported:boolean, helper?:string, exePath?:string, buildHint?:string, reason?:string}}
 */
export function resolveInputHelper(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const libDir = opts.libDir ?? HERE;
  if (platform === 'win32') {
    return { supported: true, helper: 'auto' }; // index.js keeps its existing staging logic
  }
  if (platform === 'darwin') {
    const candidates = [
      opts.exePath,                                   // explicit override
      path.join(libDir, 'RspInputHost.darwin'),       // built next to sources (dev)
      path.join(opts.hostDir ?? '', 'RspInputHost.darwin'), // staged into hostDir (installed)
    ].filter(Boolean);
    const found = candidates.find((p) => existsSync(p));
    if (found) return { supported: true, helper: 'exe', exePath: found };
    return {
      supported: false,
      buildHint: 'cd lib && swiftc -O input-helper-darwin.swift -o RspInputHost.darwin -framework AppKit -framework ApplicationServices -framework IOKit',
      reason: 'RspInputHost.darwin not built/found; screen capture works but input injection is unavailable until the helper is built and Accessibility permission is granted',
    };
  }
  return { supported: false, reason: `no input backend for platform ${platform}` };
}

/**
 * One-shot platform summary for logs/diagnostics (/info extras).
 */
export async function describePlatform(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const input = resolveInputHelper(opts);
  const pipeline = await resolvePipeline(opts);
  return {
    platform,
    supported: SUPPORTED_PLATFORMS.includes(platform),
    capture: pipeline ? (platform === 'darwin' ? 'avfoundation' : 'ddagrab/gdigrab') : null,
    input: input.supported ? (platform === 'darwin' ? 'cgevent' : 'sendinput') : null,
    inputDetail: input,
  };
}
