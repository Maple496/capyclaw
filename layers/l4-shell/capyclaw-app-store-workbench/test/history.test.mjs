/** 浏览历史：recordView 计数与落盘、recent 按最近查看排序、坏文件容错、filePath=null 只在内存。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHistory } from '../lib/history.mjs'
import { quiet } from './helpers.mjs'

test('history：recordView 累加计数、原子落盘、recent 按最近查看排序', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'app-store-history-')), 'history.json')
  const h = createHistory({ filePath: file, log: quiet })
  assert.deepEqual(await h.snapshot(), { history: {}, recent: [] })
  const t1 = new Date('2026-12-18T01:00:00.000Z')
  const t2 = new Date('2026-12-18T02:00:00.000Z')
  assert.deepEqual(await h.recordView('a', t1), { count: 1, lastAt: t1.toISOString() })
  await h.recordView('b', t2)
  await h.recordView('a', t2)
  const onDisk = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(onDisk, { a: { count: 2, lastAt: t2.toISOString() }, b: { count: 1, lastAt: t2.toISOString() } })
  assert.ok(!existsSync(`${file}.tmp-${process.pid}`), 'tmp 应被 rename 掉')
  assert.deepEqual(await h.recent(), ['a', 'b'], '同一时刻按 id 稳定排序')
  assert.deepEqual(await h.recent({ limit: 1 }), ['a'])
  assert.equal(h.file, file)
})

test('history：重开读回上次的历史；坏文件按空历史不抛错；filePath=null 只在内存', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-history-'))
  const file = path.join(dir, 'history.json')
  await createHistory({ filePath: file, log: quiet }).recordView('a')
  assert.deepEqual(await createHistory({ filePath: file, log: quiet }).recent(), ['a'])

  const bad = path.join(dir, 'bad.json')
  writeFileSync(bad, '{not json', 'utf8')
  const warns = []
  assert.deepEqual(await createHistory({ filePath: bad, log: { warn: (m) => warns.push(m) } }).recent(), [])
  assert.equal(warns.length, 1)

  /* 形状不合法的条目被归一：count 非正数 → 0，lastAt 非字符串 → null */
  const odd = path.join(dir, 'odd.json')
  writeFileSync(odd, JSON.stringify({ x: { count: '3', lastAt: 5 }, y: null, z: { count: -1 } }), 'utf8')
  const h = createHistory({ filePath: odd, log: quiet })
  assert.deepEqual(await h.snapshot(), { history: { x: { count: 3, lastAt: null }, z: { count: 0, lastAt: null } }, recent: ['x', 'z'] })

  const mem = createHistory({ filePath: null, log: quiet })
  await mem.recordView('m')
  assert.deepEqual(await mem.recent(), ['m'])
  assert.equal(mem.file, null)
})
