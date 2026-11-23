/**
 * 心跳节奏单一真源防漂移测试（P2-13b）。
 *
 * heartbeat-worker.js 是原样拷贝的经典 Web Worker，运行时不能 import npm 模块，
 * 只能以 setInterval 字面量承载节奏；本测试把该字面量钉死等于 editor/heartbeat.mjs
 * 的 HEARTBEAT_INTERVAL_MS，确保「worker 4s vs 客户端 3s」这类漂移不再发生。
 * 客户端侧（document-workbench）直接 import 常量，天然无漂移，不在此重复断言。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HEARTBEAT_INTERVAL_MS } from '../src/editor/heartbeat.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const workerSrc = fs.readFileSync(path.join(here, '../src/editor/heartbeat-worker.js'), 'utf8')

test('心跳间隔单一真源为报告建议的 3s', () => {
  assert.equal(HEARTBEAT_INTERVAL_MS, 3000)
})

test('worker 的 setInterval 字面量必须等于 HEARTBEAT_INTERVAL_MS（防漂移）', () => {
  const m = workerSrc.match(/setInterval\([\s\S]*?\},\s*(\d+)\s*\)/)
  assert.ok(m, 'heartbeat-worker.js 应含 setInterval(..., N) 心跳定时器')
  assert.equal(
    Number(m[1]),
    HEARTBEAT_INTERVAL_MS,
    'worker 心跳节奏必须等于 HEARTBEAT_INTERVAL_MS；改动请同步 editor/heartbeat.mjs 与本字面量',
  )
})

test('worker 不再残留过期的「4 秒 / 5 秒判过期」注释', () => {
  assert.ok(!/每\s*4\s*秒/.test(workerSrc), '不应再写「每 4 秒」')
  assert.ok(!/5\s*秒时被判过期/.test(workerSrc), '不应再写「5 秒判过期」的过期缓冲注释')
})
