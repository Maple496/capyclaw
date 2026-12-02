import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  LEDGER_FILENAME,
  ledgerFileFor,
  fingerprintOf,
  normalizeEntry,
  appendLedger,
  readLedger,
  aggregateLedger,
  summarizeLedger,
} from '../src/ledger.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-ledger-'))

test('ledgerFileFor joins plugin-data/capyclaw and degrades to null', () => {
  assert.equal(ledgerFileFor(null), null)
  assert.equal(ledgerFileFor(''), null)
  const dir = tmp()
  assert.equal(ledgerFileFor(dir), path.join(dir, 'plugin-data', 'capyclaw', LEDGER_FILENAME))
})

/* 2026-11-27：测试进程不许写用户真实台账。
 * 曾经的现场：`node --test` 里带着真实的 DSH_PROFILE_DIR，mount 一个工作台就把
 * demo-workbench / zz-hosttest-diag / real-network 和故意抛的 `factory boom` 写进
 * 用户台账，排障时被当成真故障追了一轮。 */
test('ledgerFileFor：测试进程 + 真实 profile 目录 → 拒绝（返回 null）', () => {
  const prev = process.env.NODE_TEST_CONTEXT
  process.env.NODE_TEST_CONTEXT = 'child-v8'
  try {
    assert.equal(ledgerFileFor('C:/Users/someone/.dsh/profiles/desktop'), null,
      '测试进程指向真实 profile 时不许给出台账路径')
    assert.ok(ledgerFileFor(tmp()), '临时目录仍可记台账——测试断言台账就该指到 temp')
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT
    else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('append + read roundtrip normalizes entries', () => {
  const dir = tmp()
  const file = ledgerFileFor(dir)
  const e = appendLedger({ source: 'wizard', name: '@capyclaw/x', action: 'install', ok: false, code: 'E1', message: 'boom' }, { file })
  assert.ok(e)
  assert.equal(e.ok, false)
  assert.equal(e.phase, 'runtime')
  assert.ok(typeof e.at === 'number')
  assert.ok(e.fingerprint)
  const rows = readLedger({ file })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].name, '@capyclaw/x')
  assert.equal(rows[0].code, 'E1')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('appendLedger never throws and degrades without file', () => {
  assert.equal(appendLedger({ name: 'x' }, { file: null }), null)
  assert.equal(appendLedger({ name: 'x' }, {}), null)
  // unwritable location (a file standing in for the directory) must not throw
  const dir = tmp()
  const blocker = path.join(dir, 'blocker')
  fs.writeFileSync(blocker, 'x')
  assert.equal(appendLedger({ name: 'x' }, { file: path.join(blocker, 'sub', 'l.jsonl') }), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('fingerprint normalizes numbers/addresses so recurrences group', () => {
  const a = fingerprintOf({ name: 'n', code: 'c', message: 'listen EADDRINUSE port 8765 pid 123' })
  const b = fingerprintOf({ name: 'n', code: 'c', message: 'listen EADDRINUSE port 9999 pid 456' })
  assert.equal(a, b)
  const c = fingerprintOf({ name: 'other', code: 'c', message: 'listen EADDRINUSE port 8765' })
  assert.notEqual(a, c)
})

test('rotation keeps one generation (.1) when over maxBytes', () => {
  const dir = tmp()
  const file = ledgerFileFor(dir)
  appendLedger({ name: 'old', message: 'x'.repeat(300) }, { file, maxBytes: 200 })
  appendLedger({ name: 'new', message: 'y' }, { file, maxBytes: 200 })
  assert.ok(fs.existsSync(`${file}.1`))
  const rows = readLedger({ file })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].name, 'new')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('readLedger skips corrupt lines and applies filters', () => {
  const dir = tmp()
  const file = ledgerFileFor(dir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const base = Date.now()
  const lines = [
    JSON.stringify(normalizeEntry({ at: base - 5000, source: 'wizard', name: 'a', action: 'install', ok: true })),
    '{corrupt',
    JSON.stringify(normalizeEntry({ at: base - 1000, source: 'suite-kit', name: 'b', suite: 's', action: 'mounted', ok: true, degraded: true })),
    JSON.stringify(normalizeEntry({ at: base, source: 'service-host', name: 'b', action: 'dispatch-error', ok: false, code: 'D' })),
  ]
  fs.writeFileSync(file, lines.join('\n') + '\n')
  assert.equal(readLedger({ file }).length, 3)
  assert.equal(readLedger({ file, since: base - 2000 }).length, 2)
  assert.equal(readLedger({ file, name: 's' }).length, 1) // suite match
  assert.equal(readLedger({ file, name: 'b' }).length, 2) // name match across sources
  assert.equal(readLedger({ file, source: 'wizard' }).length, 1)
  assert.equal(readLedger({ file, errorsOnly: true }).length, 1)
  assert.equal(readLedger({ file, degradedOnly: true }).length, 1)
  assert.equal(readLedger({ file, limit: 1 }).length, 1)
  assert.equal(readLedger({ file: path.join(dir, 'missing.jsonl') }).length, 0)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('aggregateLedger groups recurrences count-desc with first/last', () => {
  const dir = tmp()
  const file = ledgerFileFor(dir)
  const t0 = Date.now()
  appendLedger({ at: t0, name: 'n', code: 'c', message: 'port 1 in use', ok: false }, { file })
  appendLedger({ at: t0 + 10, name: 'n', code: 'c', message: 'port 2 in use', ok: false }, { file })
  appendLedger({ at: t0 + 20, name: 'm', code: 'z', message: 'other', ok: false }, { file })
  const groups = aggregateLedger(readLedger({ file }))
  assert.equal(groups.length, 2)
  assert.equal(groups[0].count, 2)
  assert.equal(groups[0].firstAt, t0)
  assert.equal(groups[0].lastAt, t0 + 10)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('summarizeLedger reports per-plugin status and top errors', () => {
  const now = Date.now()
  const entries = [
    normalizeEntry({ at: now - 100, name: 'a', action: 'mounted', ok: true }),
    normalizeEntry({ at: now - 50, name: 'b', action: 'listen-error', ok: false, code: 'L' }),
    normalizeEntry({ at: now - 10, name: 'b', action: 'listen-error', ok: false, code: 'L' }),
    normalizeEntry({ at: now - 48 * 3600 * 1000, name: 'old', action: 'x', ok: false }),
  ]
  const s = summarizeLedger(entries, { now })
  assert.equal(s.events, 3)
  assert.equal(s.errors, 2)
  assert.equal(s.per[0].name, 'b')
  assert.equal(s.per[0].errors, 2)
  assert.equal(s.per[0].lastAction, 'listen-error')
  assert.equal(s.top.length, 1)
  assert.equal(s.top[0].count, 2)
})