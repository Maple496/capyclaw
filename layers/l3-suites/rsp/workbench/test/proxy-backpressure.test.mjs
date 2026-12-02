// H.264 代理背压单测：慢消费者缓冲超限即断开，不再无条件 res.write。
import test from 'node:test'
import assert from 'node:assert/strict'
import { h264ProxyChunk } from '../lib/workbench.mjs'

function fakeRes(writableLength = 0) {
  return {
    writableLength,
    writes: 0,
    destroyed: false,
    ended: false,
    write() { this.writes++ },
    destroy() { this.destroyed = true },
    end() { this.ended = true },
  }
}

test('缓冲未超限：正常转发', () => {
  const res = fakeRes(1024)
  let cleaned = 0
  const onChunk = h264ProxyChunk(res, () => { cleaned++ }, 4096)
  onChunk(Buffer.alloc(16))
  onChunk(Buffer.alloc(16))
  assert.equal(res.writes, 2)
  assert.equal(cleaned, 0)
  assert.equal(res.destroyed, false)
})

test('缓冲超限：cleanup + destroy，且不再 write', () => {
  const res = fakeRes(8192)
  let cleaned = 0
  const onChunk = h264ProxyChunk(res, () => { cleaned++ }, 4096)
  onChunk(Buffer.alloc(16))
  assert.equal(cleaned, 1)
  assert.equal(res.destroyed, true)
  assert.equal(res.writes, 0)
  // 超限后继续来帧也不应再写
  onChunk(Buffer.alloc(16))
  assert.equal(res.writes, 0)
})

test('边界：writableLength 恰等于上限仍转发（> 才断）', () => {
  const res = fakeRes(4096)
  let cleaned = 0
  const onChunk = h264ProxyChunk(res, () => { cleaned++ }, 4096)
  onChunk(Buffer.alloc(16))
  assert.equal(res.writes, 1)
  assert.equal(cleaned, 0)
})

test('write 抛错被吞掉（连接已断时不炸进程）', () => {
  const res = fakeRes(0)
  res.write = () => { throw new Error('EPIPE') }
  const onChunk = h264ProxyChunk(res, () => {}, 4096)
  assert.doesNotThrow(() => onChunk(Buffer.alloc(16)))
})

test('默认上限 64MB（对齐 agent 侧 terminate 阈值）', () => {
  const res = fakeRes(64 * 1024 * 1024)
  let cleaned = 0
  const onChunk = h264ProxyChunk(res, () => { cleaned++ })
  onChunk(Buffer.alloc(16))
  assert.equal(res.writes, 1) // 等于上限不断
  res.writableLength = 64 * 1024 * 1024 + 1
  onChunk(Buffer.alloc(16))
  assert.equal(cleaned, 1)
  assert.equal(res.destroyed, true)
})
