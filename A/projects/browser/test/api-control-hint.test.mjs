/**
 * /api/control 400 文案回归（browser 审计修复：hint 必须与实际动作集一致，含 resume）。
 *
 * src/server/routes/api.mjs 依赖构建期才生成的 infra/http.mjs（readBody/send），
 * 无法在 src 直接 import。这里把 api.mjs 原样拷到临时目录，配一个语义等价的
 * http-utils 桩（readBody 解析 JSON body、send 写 JSON），直接驱动真实路由逻辑：
 * 非法 action → 400 且 hint 列出 close/resume/headless；三个合法 action 均被接受。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_SRC = path.join(HERE, '..', 'src', 'server', 'routes', 'api.mjs')

function stageApi(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-stage-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'routes'), { recursive: true })
  fs.copyFileSync(API_SRC, path.join(dir, 'routes', 'api.mjs'))
  fs.writeFileSync(path.join(dir, 'http-utils.mjs'),
    'export async function readBody(req, limit = 1048576) {\n' +
    '  const chunks = []; let size = 0\n' +
    '  for await (const c of req) { size += c.length; if (size > limit) throw new Error("body too large"); chunks.push(c) }\n' +
    '  const text = Buffer.concat(chunks).toString("utf8")\n' +
    '  return text ? JSON.parse(text) : {}\n' +
    '}\n' +
    'export function send(req, res, status, obj) { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)) }\n')
  return pathToFileURL(path.join(dir, 'routes', 'api.mjs')).href
}

function mockEngine() {
  return {
    close: async () => ({ closed: true }),
    resume: async () => ({ running: true }),
    setHeadless: async (v) => ({ headless: !!v }),
    status: () => ({}),
    actionLog: () => [],
  }
}

async function callControl(routes, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.method = 'POST'
  const res = { statusCode: null, body: null, writeHead(s) { this.statusCode = s }, end(b) { this.body = b } }
  const u = new URL('http://127.0.0.1/api/control')
  for (const h of routes) { if (await h(req, res, u)) return res }
  throw new Error('没有路由处理 /api/control')
}

test('/api/control 非法 action：400 且 hint 含 resume（与动作集一致）', async (t) => {
  const { createApiRoutes } = await import(stageApi(t))
  const routes = createApiRoutes({ engine: mockEngine() })
  const res = await callControl(routes, { action: 'bogus' })
  assert.equal(res.statusCode, 400)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'ARG_INVALID')
  assert.match(payload.error.hint, /resume/, 'hint 必须列出 resume（修复前缺失）')
  assert.match(payload.error.hint, /close/)
  assert.match(payload.error.hint, /headless/)
})

test('/api/control 空 action：400 hint 同样含 resume', async (t) => {
  const { createApiRoutes } = await import(stageApi(t))
  const routes = createApiRoutes({ engine: mockEngine() })
  const res = await callControl(routes, {})
  assert.equal(res.statusCode, 400)
  assert.match(JSON.parse(res.body).error.hint, /resume/)
})

test('/api/control 三个合法 action 均被接受（close/resume/headless）', async (t) => {
  const { createApiRoutes } = await import(stageApi(t))
  const routes = createApiRoutes({ engine: mockEngine() })
  for (const action of ['close', 'resume', 'headless']) {
    const res = await callControl(routes, { action, value: true })
    assert.equal(res.statusCode, 200, `${action} 应被接受`)
    assert.equal(JSON.parse(res.body).ok, true)
  }
})