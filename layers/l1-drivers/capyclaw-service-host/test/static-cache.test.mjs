/**
 * 静态读盘策略语义测试（tuning.staticCacheMode）。
 *
 * 三个方案必须在**可观察行为**上不同，否则进化搜索拿不到区分度：
 *   validate —— (size,mtime) 校验：文件改写 ⇒ 立即新内容；同尺寸且 mtime 被伪装回去 ⇒ 信任缓存
 *   ttl      —— 不做 stat：改写后在 TTL 窗口内仍是旧内容，超过窗口才刷新
 *   off      —— 不缓存：任何改写立刻可见
 * 顺带钉住上限语义（staticCacheMaxEntries=0 ⇒ 等于不缓存）与 HEAD 语义（无 body、长度正确）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createServiceApp } from '../src/index.mjs'
import { setTuning, resetTuning, tuning, TUNING_SPACE } from '../src/tuning.mjs'

const BODY_A = 'hello-aaaa'
const BODY_B = 'hello-bbbb' /* 与 A 等长，避免靠长度兜底 */

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-static-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略 */ } })
  const file = path.join(dir, 'a.txt')
  fs.writeFileSync(file, BODY_A)
  const app = createServiceApp({ id: 'test-static', ledgerFile: null })
  app.static('/ui', dir)
  t.after(() => resetTuning())
  return { app, dir, file }
}

async function get(app, url = '/ui/a.txt', method = 'GET') {
  const res = {
    statusCode: 0,
    headers: null,
    body: null,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; return this },
    end(chunk) {
      this.body = chunk === undefined ? null : (Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      this.ended = true
    },
    on() {},
    destroy() {},
  }
  await app.dispatch({ method, url, headers: {} }, res)
  return res
}

test('validate：改写文件（mtime 变）后立即返回新内容', async (t) => {
  setTuning({ staticCacheMode: 'validate' })
  const { app, file } = fixture(t)
  assert.equal((await get(app)).body.toString(), BODY_A)
  await new Promise((resolve) => setTimeout(resolve, 25))
  fs.writeFileSync(file, BODY_B)
  assert.equal((await get(app)).body.toString(), BODY_B)
})

test('validate：同尺寸且 mtime 被伪装回去 ⇒ 信任 (size,mtime) 缓存（该方案的已知边界）', async (t) => {
  setTuning({ staticCacheMode: 'validate' })
  const { app, file } = fixture(t)
  /* 先把 mtime 钉成整秒值，保证写回时能被精确复现（sub-ms 精度会被 stat 截断） */
  const pinned = new Date(1600000000000)
  fs.utimesSync(file, pinned, pinned)
  assert.equal((await get(app)).body.toString(), BODY_A)
  fs.writeFileSync(file, BODY_B)
  fs.utimesSync(file, pinned, pinned)
  assert.equal((await get(app)).body.toString(), BODY_A, 'validate 只信 (size,mtime)，这是其信任模型的边界')
})

test('ttl：TTL 窗口内返回旧内容，超过窗口后刷新', async (t) => {
  setTuning({ staticCacheMode: 'ttl', staticCacheTTLms: 60 })
  const { app, file } = fixture(t)
  assert.equal((await get(app)).body.toString(), BODY_A)
  fs.writeFileSync(file, BODY_B)
  assert.equal((await get(app)).body.toString(), BODY_A, 'TTL 窗口内应是旧内容')
  await new Promise((resolve) => setTimeout(resolve, 90))
  assert.equal((await get(app)).body.toString(), BODY_B, '超过 TTL 应刷新')
})

test('off：不缓存，改写立刻可见', async (t) => {
  setTuning({ staticCacheMode: 'off' })
  const { app, file } = fixture(t)
  assert.equal((await get(app)).body.toString(), BODY_A)
  fs.writeFileSync(file, BODY_B)
  assert.equal((await get(app)).body.toString(), BODY_B)
})

test('上限语义：staticCacheMaxEntries=0 时 validate 也不复用缓存', async (t) => {
  setTuning({ staticCacheMode: 'validate', staticCacheMaxEntries: 0 })
  const { app, file } = fixture(t)
  const pinned = new Date(1600000000000)
  fs.utimesSync(file, pinned, pinned)
  assert.equal((await get(app)).body.toString(), BODY_A)
  fs.writeFileSync(file, BODY_B)
  fs.utimesSync(file, pinned, pinned)
  assert.equal((await get(app)).body.toString(), BODY_B, '缓存关闭后不能返回旧内容')
})

test('HEAD：三种模式都不带 body，且 content-length 与文件长度一致', async (t) => {
  for (const mode of ['validate', 'ttl', 'off']) {
    setTuning({ staticCacheMode: mode })
    const { app } = fixture(t)
    const res = await get(app, '/ui/a.txt', 'HEAD')
    assert.equal(res.statusCode, 200, mode)
    assert.equal(res.body, null, `${mode} HEAD 不得带 body`)
    assert.equal(res.headers['content-length'], BODY_A.length, `${mode} content-length`)
    assert.equal(res.headers['cache-control'], 'no-cache', `${mode} 响应头政策不变`)
  }
})

test('404 语义：三种模式下不存在的文件都不得变成 500', async (t) => {
  for (const mode of ['validate', 'ttl', 'off']) {
    setTuning({ staticCacheMode: mode })
    const { app } = fixture(t)
    const res = await get(app, '/ui/missing.txt')
    assert.notEqual(res.statusCode, 500, `${mode} 不得 500`)
  }
})

/**
 * 钉住默认值：它来自 2026-11-26 的进化搜索 + 三份独立确认跑（见 evolution/ 与
 * docs/foundation-evolution-2026-11-26.md）。改动默认值前请先看那份报告的
 * 「最终默认值」一节——把 ttl 改回 validate 等于把 staticServe 吞吐退回去 20–25%，
 * 这必须是显式决策而不是顺手重构的副作用。
 */
test('默认策略：staticCacheMode=ttl，且 TTL 默认 1000ms', async (t) => {
  resetTuning()
  const s = tuning()
  assert.equal(s.staticCacheMode, 'ttl', '默认静态读盘策略应为 ttl（进化搜索固化）')
  assert.equal(s.staticCacheTTLms, 1000, '默认 TTL 应为 1000ms：窗口内的陈旧上限')
  assert.equal(TUNING_SPACE.staticCacheMode.default, 'ttl', '可进化空间的默认值必须与 DEFAULTS 一致')
  assert.equal(TUNING_SPACE.staticCacheTTLms.default, 1000, '可进化空间的默认值必须与 DEFAULTS 一致')
  /* validate 仍必须是可注入的一档：需要「改完立刻可见」时靠它，不靠改代码 */
  assert.ok(TUNING_SPACE.staticCacheMode.values.includes('validate'), 'validate 必须保留为可选项')
})