#!/usr/bin/env node
/**
 * smoke-real.mjs — real-mode smoke test (bench/ only; not part of the measured run).
 *
 * Stage 1: raw playwright launch → goto data:URL → title/UA (proves Chromium can spawn).
 * Stage 2: real createBrowserEngine + local static fixture → navigate/snapshot/click/fill/status.
 *
 * Usage (workdir = layers/l3-suites/browser): node bench/smoke-real.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createBrowserEngine } from '../src/mcp/engine.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const noopOps = { platform: process.platform, selfPid: process.pid, list: async () => [], kill: async () => {} }
const BASE_CFG = {
  headless: true, humanize: false, polite: false, stealth: false, loginVault: false,
  restoreTabs: false, reapOrphans: false, idleTimeoutMs: 0, maxRunningEngines: 0,
  navigationTimeoutMs: 20000, actionTimeoutMs: 10000,
}

function serveFixtures() {
  const www = path.join(HERE, 'www')
  const server = http.createServer((req, res) => {
    const name = req.url === '/' ? '/index.html' : req.url.split('?')[0]
    const file = path.join(www, path.normalize(name))
    if (!file.startsWith(www) || !fs.existsSync(file)) { res.writeHead(404); res.end('nf'); return }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(fs.readFileSync(file))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })))
}

function parseRef(text, role) {
  const m = text.match(new RegExp(`- ${role} "[^"]*" \\[ref=(e\\d+)\\]`))
  if (!m) throw new Error(`smoke: 快照里找不到 role=${role} 的 ref`)
  return m[1]
}

const t0 = performance.now()
const playwright = await import('playwright')
console.log('[smoke] playwright resolved:', import.meta.resolve ? '' : '')
console.log('[smoke] chromium executable:', playwright.chromium.executablePath())

// ---- stage 1: raw launch ----
{
  const a = performance.now()
  const browser = await playwright.chromium.launch({ headless: true })
  const launchMs = performance.now() - a
  const page = await browser.newPage()
  await page.goto('data:text/html,<title>smoke</title><h1>hi</h1>', { waitUntil: 'domcontentloaded' })
  const info = await page.evaluate(() => ({ title: document.title, ua: navigator.userAgent, h1: (document.querySelector('h1') || {}).textContent }))
  console.log(`[smoke] stage1 raw launch ok in ${launchMs.toFixed(0)}ms | browser.version()=${browser.version()}`)
  console.log('[smoke] stage1 page:', JSON.stringify(info))
  await browser.close()
}

// ---- stage 2: real engine + local fixture ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-smoke-'))
const hostDir = path.join(tmp, 'engine')
fs.mkdirSync(hostDir, { recursive: true })
const { server, port } = await serveFixtures()
let engine
try {
  const a = performance.now()
  engine = await createBrowserEngine({ hostDir, config: { ...BASE_CFG }, playwright, processOps: noopOps })
  const nav = await engine.navigate({ url: `http://127.0.0.1:${port}/index.html` })
  console.log(`[smoke] stage2 engine created+navigated in ${(performance.now() - a).toFixed(0)}ms | url=${nav.url} title=${nav.title}`)
  const snap = await engine.snapshot({})
  console.log(`[smoke] stage2 snapshot: elements=${snap.elements} interactive=${snap.interactive} textChars=${snap.text.length} truncated=${snap.truncated}`)
  const ref = parseRef(snap.text, 'button')
  const click = await engine.click({ ref })
  console.log(`[smoke] stage2 click: ${click.clicked} | snapshot elements=${click.snapshot.elements}`)
  const fref = parseRef(click.snapshot.text, 'textbox')
  const fill = await engine.fill({ ref: fref, text: 'smoke-value' })
  console.log(`[smoke] stage2 fill: ${fill.filled} typed=${JSON.stringify(fill.typed)}`)
  const st = engine.status()
  console.log(`[smoke] stage2 status: running=${st.running} channel=${st.channel} tabs=${st.tabs.length} ua=${st.ua ? st.ua.slice(0, 80) : '(empty)'}`)
  console.log(`[smoke] SMOKE PASS in ${(performance.now() - t0).toFixed(0)}ms total`)
} finally {
  try { if (engine) await engine.close() } catch (e) { console.error('[smoke] close error:', e && e.message) }
  try { server.close() } catch { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
}