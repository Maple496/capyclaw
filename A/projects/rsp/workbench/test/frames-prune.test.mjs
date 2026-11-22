// 回归：rsp_screen 抓帧落盘必须有界（磁盘版 session-keeper 事故模式），
// 且查看器 innerHTML 插值必须转义（目标名/基址来自调用者可控的 rsp_connect 参数）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pruneFrames } from '../lib/tools.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

test('pruneFrames 只保留最近 40 张抓帧', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rsp-frames-'))
  // 60 张帧：名字里的时间戳单调递增，sort() 即时间序
  for (let i = 0; i < 60; i++) writeFileSync(path.join(dir, `frame-${1700000000000 + i}.jpg`), 'x')
  // 混入非帧文件：不应被误删
  writeFileSync(path.join(dir, 'viewer-live.png'), 'keep')
  writeFileSync(path.join(dir, 'notes.txt'), 'keep')
  pruneFrames(dir)
  const left = readdirSync(dir).filter((n) => /^frame-\d+\.jpg$/.test(n)).sort()
  assert.equal(left.length, 40)
  assert.equal(left[0], 'frame-1700000000020.jpg') // 最旧 20 张被删
  assert.equal(left[39], 'frame-1700000000059.jpg')
  assert.ok(readdirSync(dir).includes('viewer-live.png'))
  assert.ok(readdirSync(dir).includes('notes.txt'))
})

test('pruneFrames 不足上限时一张不删', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rsp-frames-'))
  for (let i = 0; i < 5; i++) writeFileSync(path.join(dir, `frame-${1700000000000 + i}.jpg`), 'x')
  pruneFrames(dir)
  assert.equal(readdirSync(dir).filter((n) => n.startsWith('frame-')).length, 5)
})

test('pruneFrames 目录不存在时静默返回', () => {
  assert.doesNotThrow(() => pruneFrames(path.join(tmpdir(), 'rsp-frames-definitely-missing-xyz')))
})

test('查看器 innerHTML 插值全部经 esc 转义', () => {
  const html = readFileSync(path.join(here, '..', 'ui', 'index.html'), 'utf8')
  assert.match(html, /function esc\(s\)/)
  // fillSelect 的 label 与 renderStatus 的 k/v 都必须包 esc(...)
  assert.match(html, /sel\.innerHTML = options\.map\(\(\[v, label\]\) => .*esc\(label\)/)
  assert.match(html, /\$\('status'\)\.innerHTML = rows\.map\(\(\[k, v\]\) => .*esc\(k\).*esc\(v\)/)
  // 不允许再出现未转义的裸 label / 裸 v 插值
  assert.ok(!/'>' \+ label \+ '<\/option>'/.test(html))
  assert.ok(!/'<span class="v">' \+ v \+ '<\/span>'/.test(html))
})
