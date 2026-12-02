// Unified log query entry (capyclaw_plugin_log): ledger + wizard operation ring +
// host crash reports, one tool. Read-only, local-only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { appendLedger } from '@capyclaw/plugin-kit/ledger'

function harness(dir) {
  const tools = new Map()
  const ctx = {
    profileContext: { dir },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    pluginManager: {
      async listBundles() { return [] },
      async installBundle() { return { application: 'applied' } },
      async setBundleEnabled() { return { application: 'applied' } },
    },
  }
  const dispose = apply(ctx)
  return { tools, dispose, log: (args) => tools.get('capyclaw_plugin_log').execute(args || {}) }
}
function tmpProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-pluginlog-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: {} }))
  return dir
}
function writeOplog(dir, rows) {
  const f = path.join(dir, 'plugin-data', 'capyclaw', 'operation-log.json')
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, JSON.stringify(rows))
  return f
}

test('oplog view returns newest rows, filters by name/since, caps limit', async () => {
  const dir = tmpProfile()
  const h = harness(dir)
  try {
    writeOplog(dir, [
      { at: 1000, name: 'a', action: 'install', ok: true },
      { at: 2000, name: 'b', action: 'enable', ok: true },
      { at: 3000, name: 'a', action: 'remove', ok: false },
    ])
    const all = await h.log({ view: 'oplog' })
    assert.equal(all.ok, true)
    assert.equal(all.count, 3)
    assert.equal(all.total, 3)
    assert.equal(all.entries[2].action, 'remove')
    const named = await h.log({ view: 'oplog', name: 'a' })
    assert.equal(named.count, 2)
    const since = await h.log({ view: 'oplog', sinceMs: 2500 })
    assert.equal(since.count, 1)
    const capped = await h.log({ view: 'oplog', limit: 1 })
    assert.equal(capped.count, 1)
    assert.equal(capped.entries[0].at, 3000)
  } finally { h.dispose() }
})

test('oplog view tolerates missing/corrupt ring file', async () => {
  const dir = tmpProfile()
  const h = harness(dir)
  try {
    const missing = await h.log({ view: 'oplog' })
    assert.equal(missing.ok, true)
    assert.equal(missing.count, 0)
    const f = writeOplog(dir, [])
    fs.writeFileSync(f, '{corrupt')
    const corrupt = await h.log({ view: 'oplog' })
    assert.equal(corrupt.ok, true)
    assert.equal(corrupt.count, 0)
  } finally { h.dispose() }
})

test('crashes view lists crash-*.log newest first and ignores other files', async () => {
  const dir = tmpProfile()
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-crashes-'))
  fs.writeFileSync(path.join(logs, 'crash-old-host.log'), 'old')
  fs.writeFileSync(path.join(logs, 'crash-new-host.log'), 'new')
  fs.writeFileSync(path.join(logs, 'notes.txt'), 'ignore me')
  const past = new Date(Date.now() - 60000)
  fs.utimesSync(path.join(logs, 'crash-old-host.log'), past, past)
  const h = harness(dir)
  try {
    const r = await h.log({ view: 'crashes', logsDir: logs })
    assert.equal(r.ok, true)
    assert.equal(r.count, 2)
    assert.equal(r.crashes[0].name, 'crash-new-host.log')
  } finally { h.dispose() }
})

test('crashes view tails a report, caps lines/chars, rejects unknown and traversal names', async () => {
  const dir = tmpProfile()
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-crashes-'))
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`)
  fs.writeFileSync(path.join(logs, 'crash-x-host.log'), lines.join('\n'))
  fs.writeFileSync(path.join(logs, 'crash-big-host.log'), 'z'.repeat(30000))
  const h = harness(dir)
  try {
    const r = await h.log({ view: 'crashes', logsDir: logs, file: 'crash-x-host.log', tail: 10 })
    assert.equal(r.ok, true)
    assert.equal(r.lines, 10)
    assert.equal(r.truncated, false)
    assert.ok(r.tail.endsWith('line 99'))
    assert.ok(!r.tail.includes('line 89'))
    const big = await h.log({ view: 'crashes', logsDir: logs, file: 'crash-big-host.log', tail: 400 })
    assert.equal(big.truncated, true)
    assert.equal(big.tail.length, 20000)
    const unknown = await h.log({ view: 'crashes', logsDir: logs, file: 'crash-nope.log' })
    assert.equal(unknown.ok, false)
    const traversal = await h.log({ view: 'crashes', logsDir: logs, file: '../../etc/passwd' })
    assert.equal(traversal.ok, false)
  } finally { h.dispose() }
})

test('ledger views unchanged: summary/entries/aggregate still read the jsonl', async () => {
  const dir = tmpProfile()
  const h = harness(dir)
  try {
    const file = path.join(dir, 'plugin-data', 'capyclaw', 'plugin-log.jsonl')
    appendLedger({ source: 'wizard', name: 'demo', phase: 'manage', action: 'install', ok: true }, { file })
    appendLedger({ source: 'suite-kit', name: 'demo-workbench', suite: 'demo', phase: 'activate', action: 'mounted', ok: true }, { file })
    const summary = await h.log({})
    assert.equal(summary.ok, true)
    // 2 appends + 1 wizard "activated" record written by apply() itself.
    assert.equal(summary.events, 3)
    const entries = await h.log({ view: 'entries', name: 'demo' })
    assert.equal(entries.count, 2)
    const agg = await h.log({ view: 'aggregate' })
    assert.ok(Array.isArray(agg.groups))
  } finally { h.dispose() }
})
