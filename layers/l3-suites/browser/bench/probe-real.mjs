/**
 * 真实站点抽样：确认优化后的快照/导航在真实 DOM 上不退化（本地合成页之外的第二道验证）。
 * 只读操作：navigate + snapshot + scroll，不点任何东西。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createBrowserEngine } from '../src/mcp/engine.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-real-'))
const engine = await createBrowserEngine({
  hostDir: home,
  config: {
    headless: true,
    restoreTabs: false,
    reapOrphans: false,
    navigationTimeoutMs: 25000,
  },
})

const SITES = [
  'https://example.com/',
  'https://news.ycombinator.com/',
  'https://github.com/',
  'https://www.wikipedia.org/',
]

async function timed(label, fn) {
  const t0 = performance.now()
  const out = await fn()
  const ms = performance.now() - t0
  return { label, ms: +ms.toFixed(1), out }
}

try {
  for (const url of SITES) {
    const row = { url }
    try {
      const nav = await timed('navigate', () => engine.navigate({ url }))
      row.navigate = nav.ms
      row.elements = nav.out.elements
      row.chars = nav.out.snapshot.length
      row.truncated = nav.out.truncated
      row.title = nav.out.title
      const snap = await timed('snapshot', () => engine.snapshot({}))
      row.snapshot = snap.ms
      const scroll = await timed('scroll', () => engine.scroll({ direction: 'down', amount: 600 }))
      row.scroll = scroll.ms
      const status = engine.status()
      row.tabs = status.tabs.length
      row.errors = status.counters.errors
    } catch (error) {
      row.error = `${error.code || ''} ${error.message}`.trim()
    }
    console.log(JSON.stringify(row))
  }
} finally {
  await engine.close()
  fs.rmSync(home, { recursive: true, force: true })
}
