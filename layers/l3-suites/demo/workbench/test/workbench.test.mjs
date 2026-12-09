/**
 * 工作台契约测试：不起宿主，用真实的 tool-host / service-host 直接拉起业务运行时。
 * 三件事必须同时成立：工具面可调用、HTTP 面可达、内核呈现面脚本可取。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateToolArguments } from '@capyclaw/plugin-kit/tools/validate'
import { attachSurface } from '@capyclaw/foundation/workbench/surface'
import { createServiceHost } from '@capyclaw/service-host/src'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createDemoWorkbench } from '../lib/workbench.mjs'
import { ROUTING } from '../lib/routing.mjs'

const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui')

async function start(t, config = {}) {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-demo-test-'))
  const wb = createDemoWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), config })
  /* 内核路径的硬契约：suite-kit 同步校验返回形状，async 函数会让挂载直接失败。 */
  assert.ok(wb && typeof wb.then !== 'function', 'createDemoWorkbench 必须同步返回 { app, registry }，不能是 async')
  const listening = await wb.app.listen({ port: 0, hostDir })
  t.after(async () => {
    await wb.close()
    try { fs.rmSync(hostDir, { recursive: true, force: true }) } catch { /* 删不掉不影响测试结论 */ }
  })
  return { wb, url: listening.url }
}

test('工具面：工具名统一前缀，示例工具返回状态快照', async (t) => {
  const { wb } = await start(t)
  assert.ok(wb.registry.TOOLS.length > 0)
  for (const tool of wb.registry.TOOLS) assert.match(tool.name, /^demo_/)
  const result = wb.registry.TOOL_IMPL['demo_ping']({})
  assert.equal(result.isError, false)
  const snapshot = JSON.parse(result.content[0].text)
  assert.equal(snapshot.suite, 'demo')
  assert.equal(snapshot.mountPath, wb.mountPath)
})

test('工具面：统计口径固定（码点/空白/词段/行），参数约束真的被执行', async (t) => {
  const { wb } = await start(t)
  const stats = (input) => JSON.parse(wb.registry.TOOL_IMPL['demo_text_stats']({ text: input }).content[0].text)

  /* 口径写死，防止后续重构悄悄改语义：空文本 0 行 0 词段；行尾换行不算多一行空行。 */
  assert.deepEqual(stats(''), { chars: 0, charsNoWhitespace: 0, words: 0, lines: 0, nonEmptyLines: 0 })
  assert.deepEqual(stats('你好 world\n第二行'), { chars: 12, charsNoWhitespace: 10, words: 3, lines: 2, nonEmptyLines: 2 })
  assert.equal(stats('abc\n').lines, 2)
  assert.equal(stats('abc\n').nonEmptyLines, 1)

  /* 声明=行为：schema 声明 required/additionalProperties:false，MCP 入口就会真的挡住。 */
  const spec = wb.registry.TOOLS.find((tool) => tool.name === 'demo_text_stats')
  assert.ok(spec && spec.inputSchema, 'demo_text_stats 必须带 inputSchema')
  assert.deepEqual(validateToolArguments(spec, { text: 'abc' }), { ok: true, errors: [] })
  assert.equal(validateToolArguments(spec, {}).ok, false)
  assert.equal(validateToolArguments(spec, { text: 'abc', extra: 1 }).ok, false)
  assert.equal(validateToolArguments(spec, { text: 'a'.repeat(100001) }).ok, false)
})

test('路由卡：入口工具必须真实存在，技能名就是 app id', async (t) => {
  const { wb } = await start(t)
  assert.deepEqual(ROUTING.entryTools.filter((name) => !wb.registry.TOOL_IMPL[name]), [])
  assert.equal(ROUTING.skill, 'demo-guide')
})

test('HTTP 面：/api/status、/api/stats、静态首页、/mcp 在同一个服务上', async (t) => {
  const { url } = await start(t)
  const status = await (await fetch(url + '/api/status')).json()
  assert.equal(status.ok, true)
  assert.equal(status.suite, 'demo')

  /* HTTP 面与工具面共用一份统计实现：断言同样的口径，防止两面分叉。 */
  const stats = await (await fetch(url + '/api/stats', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'ab cd' }),
  })).json()
  assert.deepEqual(stats, { ok: true, chars: 5, charsNoWhitespace: 4, words: 2, lines: 1, nonEmptyLines: 1 })

  const missing = await fetch(url + '/api/stats', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  assert.equal(missing.status, 400)
  assert.equal((await missing.json()).code, 'BAD_ARGUMENT')

  const tooLarge = await fetch(url + '/api/stats', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'a'.repeat(100001) }),
  })
  assert.equal(tooLarge.status, 413)

  const page = await fetch(url + '/')
  assert.equal(page.status, 200)
  assert.match(await page.text(), /<title>/)
  const init = await fetch(url + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'contract-test', version: '0' } } }),
  })
  assert.equal(init.status, 200)
})

test('内核呈现面：embed.js / visibility.js 由内核提供，UI 目录不自带', async (t) => {
  const { wb, url } = await start(t)
  /* 内核 workbench@1 适配器在 setup 之后挂呈现面；这里直接用它的底层助手做同一动作。 */
  attachSurface(wb.app, { suite: 'demo', embedPath: wb.mountPath })
  for (const name of ['embed.js', 'visibility.js']) {
    const res = await fetch(url + '/' + name)
    assert.equal(res.status, 200)
    assert.equal(fs.existsSync(path.join(UI_DIR, name)), false, 'UI 目录不要自带 ' + name + '，用内核呈现面提供的')
  }
  assert.match(await (await fetch(url + '/visibility.js')).text(), /CapyclawVisibility/)
})
