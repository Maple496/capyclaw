// 回归测试：standalone-server 日志不得携带 session 凭据
//   1. 源码断言：任何 console.* 都不得插值凭据变量 / token 前缀
//   2. 行为断言：子进程起服务（DDR0_PORT 随机端口，仅回环、不联网），
//      POST /api/sync-session 注入假 token，捕获 stdout/stderr 验证无明文/前缀，
//      且缓存功能本身不受影响（/api/session-token 仍按设计返回 token）。
// 单独跑：node --test test/standalone-log.test.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const serverPath = fileURLToPath(new URL('../standalone-server.mjs', import.meta.url))
const src = readFileSync(serverPath, 'utf8')

test('源码：console 输出不插值凭据', () => {
  const offenders = src.split('\n').filter((line) =>
    /console\.(log|error|warn|info|debug|trace)\s*\(/.test(line) &&
    /(cachedSessionToken|sessionMatch|data\.sessionid|\.substring\s*\()/.test(line))
  assert.deepEqual(offenders, [], 'console 不得引用凭据变量或 token 前缀')
  assert.ok(!src.includes('cachedSessionToken.substring(0, 20)'), '旧的 token 前缀打印必须已删除')
})

test('行为：sync-session 日志只含事件名，不含 token 明文或前缀', async () => {
  const port = 40000 + Math.floor(Math.random() * 20000)
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, DDR0_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (c) => { out += c })
  child.stderr.on('data', (c) => { out += c })
  try {
    // 等服务就绪（只打回环，不触外网）
    const deadline = Date.now() + 8000
    let ready = false
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const r = await fetch(`${base}/`, { signal: AbortSignal.timeout(500) })
        if (r.status === 200) { ready = true; break }
      } catch { /* 尚未就绪 */ }
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(ready, `standalone 服务未就绪: ${out}`)

    const SECRET = 'SECRET-TOKEN-0123456789abcdef-DO-NOT-LOG'
    const res = await fetch(`${base}/api/sync-session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionid: SECRET }),
      signal: AbortSignal.timeout(4000),
    })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { success: true })
    await new Promise((r) => setTimeout(r, 200)) // 等日志落盘

    assert.ok(out.includes('Session token 已更新'), '应保留不含凭据的事件日志')
    assert.ok(!out.includes(SECRET), '日志不得含完整 token')
    assert.ok(!out.includes(SECRET.slice(0, 20)), '日志不得含 token 前缀')

    // 功能不回归：缓存仍生效，API 按设计返回 token（这是响应体，不是日志）
    const st = await fetch(`${base}/api/session-token`, { signal: AbortSignal.timeout(4000) })
    const stj = await st.json()
    assert.equal(stj.logged_in, true)
    assert.equal(stj.token, SECRET)
    assert.equal(stj.token_name, 'ddr0.sessionToken.v1')
  } finally {
    if (child.exitCode === null) {
      child.kill()
      await once(child, 'exit')
    }
  }
})
