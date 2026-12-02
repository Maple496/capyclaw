/**
 * 工作台装配测试：工具面注册/路由卡/描述符发布 + HTTP API（假 SDK，不启动真内核）。
 * 真内核端到端见 kernel.e2e.test.mjs。
 *
 * 契约（用户 2026-11-30 明确选择）：工具面只有 linux_term_exec 一个，执行入口只有终端一条。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { validateCapabilityDescriptor } from '@capyclaw/suite-kit/capability'

import { createLinuxWorkbench } from '../lib/workbench.mjs'
import { LINUX_DESCRIPTORS, LINUX_CONTRACT_VERSION } from '../lib/descriptors.mjs'
import { createFakeSdk } from './helpers.mjs'

const MOUNT_PATH = '/capyclaw/linux'

async function setup(t, { config = {}, sdkOptions = {} } = {}) {
  const toolHost = createToolHost({})
  const serviceHost = createServiceHost({})
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-unkernel-test-'))
  const sdk = createFakeSdk({ cacheDir: path.join(dataDir, 'cache'), ...sdkOptions })
  const wb = createLinuxWorkbench({
    toolHost,
    serviceHost,
    config: { mountPath: MOUNT_PATH, ...config },
    dataDir,
    sdkLoader: async () => sdk,
    log: {},
  })
  const hostDir = path.join(dataDir, 'host')
  fs.mkdirSync(hostDir, { recursive: true })
  const listener = await wb.app.listen({ port: 0, hostDir })
  const published = await wb.publishDescriptors(listener.url, { validate: validateCapabilityDescriptor })
  t.after(async () => {
    await wb.close()
    try {
      fs.rmSync(dataDir, { recursive: true, force: true })
    } catch {
      /* Windows 上偶尔文件句柄未释放，不影响测试结论 */
    }
  })
  const call = (name, args = {}) => wb.registry.TOOL_IMPL[name](args)
  const parse = (result) => JSON.parse(result.content[0].text)
  const json = async (suffix, init) => {
    const response = await fetch(`${listener.url}${suffix}`, init)
    const body = await response.json().catch(() => ({}))
    return { status: response.status, body }
  }
  const post = (suffix, payload) => json(suffix, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return { wb, sdk, toolHost, listener, published, call, parse, json, post, dataDir }
}

test('HTTP 终端：open → SSE 输出 → input 回显 → resize → exit 结束 → close', async (t) => {
  const { listener, post, sdk } = await setup(t)
  const opened = await post('/api/term/open', { name: 'web', cols: 90, rows: 25 })
  assert.equal(opened.status, 200, JSON.stringify(opened.body))
  assert.equal(opened.body.term.cols, 90)
  assert.equal(opened.body.term.rows, 25)

  // 订阅 SSE：读到 data 事件直到出现 end
  const stream = await fetch(`${listener.url}/api/term/stream?name=web&since=0`)
  assert.equal(stream.status, 200)
  assert.match(stream.headers.get('content-type'), /text\/event-stream/)
  const reader = stream.body.getReader()
  const dec = new TextDecoder()
  // SSE 原始文本；data 事件的 payload 是 base64 字节，解码后再匹配明文。
  let raw = ''
  let text = ''
  const absorb = () => {
    for (const block of raw.split('\n\n')) {
      const dataLine = block.split('\n').find((line) => line.startsWith('data: '))
      if (block.startsWith('event: data') && dataLine) {
        const { b64 } = JSON.parse(dataLine.slice(6))
        text += Buffer.from(b64, 'base64').toString('utf8')
      }
    }
  }
  const readUntil = async (re, ms = 5000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      absorb()
      if (re.test(text) || re.test(raw)) return
      const { value, done } = await reader.read()
      if (done) break
      raw += dec.decode(value, { stream: true })
    }
    throw new Error(`SSE 未出现 ${re}，明文：${text.slice(-200)} 原文：${raw.slice(-200)}`)
  }

  // 输入经 POST 进入 pty，回显经 SSE 推回来
  const typed = await post('/api/term/input', { name: 'web', data: 'hello-pty\n' })
  assert.equal(typed.status, 200)
  await readUntil(/hello-pty/)
  assert.equal(sdk.record.ptyInput, 'hello-pty\n')

  // 尺寸调整
  const resized = await post('/api/term/resize', { name: 'web', cols: 120, rows: 40 })
  assert.equal(resized.status, 200)
  assert.deepEqual([resized.body.cols, resized.body.rows], [120, 40])

  // 输入 exit：会话结束，SSE 推 end 事件
  await post('/api/term/input', { name: 'web', data: 'exit\n' })
  await readUntil(/event: end/)
  await reader.cancel().catch(() => {})

  // 结束后终端记录消失：再输入是 term_closed
  const after = await post('/api/term/input', { name: 'web', data: 'x' })
  assert.equal(after.status, 502)
  assert.equal(after.body.code, 'term_closed')

  // 没有终端时订阅返回 404
  const none = await fetch(`${listener.url}/api/term/stream?name=ghost`)
  assert.equal(none.status, 404)

  // close 对已结束会话是幂等的
  const closed = await post('/api/term/close', { name: 'web' })
  assert.equal(closed.status, 200)
  assert.equal(closed.body.closed, false)
})

test('HTTP 终端快照：/api/term/buffer 同步返回已有输出，不挂长连接', async (t) => {
  const { listener, post } = await setup(t)
  await post('/api/term/open', { name: 'snap', cols: 80, rows: 24 })
  await post('/api/term/input', { name: 'snap', data: 'echo pyramid\n' })

  // 等待回显进入缓冲
  let body = null
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const res = await fetch(`${listener.url}/api/term/buffer?name=snap&since=0`)
    assert.equal(res.status, 200)
    body = await res.json()
    if (body.text.includes('pyramid')) break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.match(body.text, /pyramid/)
  assert.equal(typeof body.totalBytes, 'number')
  assert.equal(Buffer.from(body.b64, 'base64').toString('utf8'), body.text)

  // since 在末尾时返回空增量（用于「只看新内容」的轮询）
  const tail = await fetch(`${listener.url}/api/term/buffer?name=snap&since=${body.totalBytes}`)
  const tailBody = await tail.json()
  assert.equal(tailBody.bytes, 0)

  // 没有终端时 404，与 stream 一致
  const none = await fetch(`${listener.url}/api/term/buffer?name=ghost`)
  assert.equal(none.status, 404)
})

test('工具面：只有 linux_term_exec 一个工具', async (t) => {
  const { wb } = await setup(t)
  const names = wb.registry.TOOLS.map((tool) => tool.name)
  assert.deepEqual(names, ['linux_term_exec'])
  // domain 必须等于套件 slug：会话模式锁的 kind 来自认领方（展示墙按 slug 认领），
  // mode-gate 判可见性是 domain === lock，写成 'linux' 会让锁了 unkernel 的会话看不到工具。
  assert.equal(wb.registry.TOOL_META.linux_term_exec.domain, 'unkernel')
  assert.equal(wb.registry.TOOL_META.linux_term_exec.kind, 'write')
})

test('执行入口只有一个：/api/exec 与 /api/stop 已不存在', async (t) => {
  const { post } = await setup(t)
  for (const route of ['/api/exec', '/api/stop']) {
    const res = await post(route, { command: 'echo hi' })
    assert.equal(res.status, 404, `${route} 不该还存在（那是终端的第二个入口）`)
  }
})

test('linux_term_exec：返回命令输出与退出码，pty 回显不污染结果', async (t) => {
  const { call, parse } = await setup(t, {
    sdkOptions: {
      // 模拟真 shell：先回显（helpers 已做），再打 begin 哨兵、命令输出、done 哨兵、提示符。
      // 哨兵是 OSC（`ESC ] 9 ; … BEL`）：渲染器吞掉，屏幕上不留痕；回显里只有字面量。
      onPtyInput: ({ text, emit }) => {
        const begin = text.match(/#B([a-z0-9]{5})/)?.[1]
        if (!begin) return
        emit(`\x1b]9;#B${begin}\x07\n`)
        emit('uname: Linux\n')
        emit(`\x1b]9;#D${begin}0__\x07`)
        emit('~ # ')
      },
    },
  })
  const result = parse(await call('linux_term_exec', { command: 'uname -s' }))
  assert.equal(result.exitCode, 0)
  // 关键：结果里既不能留回显行，也不能混进哨兵；正常结束不该有多余字段
  assert.equal(result.output, 'uname: Linux')
  assert.doesNotMatch(result.output, /#B|#D|printf/)
  assert.deepEqual(Object.keys(result).sort(), ['exitCode', 'output'])
})

test('linux_term_exec：非零退出码如实返回', async (t) => {
  const { call, parse } = await setup(t, {
    sdkOptions: {
      onPtyInput: ({ text, emit }) => {
        const begin = text.match(/#B([a-z0-9]{5})/)?.[1]
        if (!begin) return
        emit(`\x1b]9;#B${begin}\x07\n`)
        emit('boom\n')
        emit(`\x1b]9;#D${begin}7__\x07`)
      },
    },
  })
  const result = parse(await call('linux_term_exec', { command: 'exit 7' }))
  assert.equal(result.exitCode, 7)
  assert.equal(result.output, 'boom')
})

test('linux_term_exec：reset 先按 Ctrl-C 再执行（救卡住的终端）', async (t) => {
  const { call, parse, sdk } = await setup(t, {
    sdkOptions: {
      onPtyInput: ({ text, emit }) => {
        const begin = text.match(/#B([a-z0-9]{5})/)?.[1]
        if (!begin) return
        emit(`\x1b]9;#B${begin}\x07\n`)
        emit('ok\n')
        emit(`\x1b]9;#D${begin}0__\x07`)
      },
    },
  })
  const result = parse(await call('linux_term_exec', { command: 'echo ok', reset: true }))
  assert.equal(result.exitCode, 0)
  assert.equal(result.output, 'ok')
  // ^C 必须在同一条命令行之前写进去，且不污染捕获窗口
  assert.ok(sdk.record.ptyInput.startsWith('\u0003'), JSON.stringify(sdk.record.ptyInput.slice(0, 20)))
  // 哨兵必须是 OSC 包起来的（屏幕上不可见），回显里只会出现字面量 `\033]9;`
  assert.match(sdk.record.ptyInput, /printf '\\033\]9;#B/)
})

test('linux_term_exec：没有 done 哨兵时超时（timedOut + hint）', async (t) => {
  const { call, parse } = await setup(t, {
    sdkOptions: { onPtyInput: () => { /* 只有回显，永远不来哨兵 */ } },
  })
  const result = parse(await call('linux_term_exec', { command: 'sleep 100', timeoutMs: 400 }))
  assert.equal(result.timedOut, true)
  assert.equal(result.exitCode, null)
  assert.match(result.hint, /超时|timeoutMs/)
})

test('路由卡：字段齐全、入口工具存在、技能指向 skill', async (t) => {
  const { wb } = await setup(t)
  const routing = wb.registry.ROUTING
  assert.equal(routing.title, 'Linux 沙箱')
  assert.equal(routing.skill, 'linux-sandbox')
  assert.equal(routing.order, 50)
  assert.ok(routing.whenToUse.length > 20)
  assert.ok(routing.triggers.length >= 5)
  assert.ok(routing.notFor.length >= 3)
  assert.deepEqual(routing.entryTools, ['linux_term_exec'])
  for (const entry of routing.entryTools) assert.ok(wb.registry.TOOL_META[entry], `入口工具 ${entry} 必须真实存在`)
})

test('能力描述符：1 条、校验通过、全部注册', async (t) => {
  const { published } = await setup(t)
  assert.equal(LINUX_DESCRIPTORS.length, 1)
  assert.equal(published.length, LINUX_DESCRIPTORS.length)
  assert.deepEqual(published.map((item) => item.name || item).sort(), LINUX_DESCRIPTORS.map((d) => d.name).sort())
  for (const descriptor of LINUX_DESCRIPTORS) {
    const verdict = validateCapabilityDescriptor(descriptor)
    assert.equal(verdict.ok, true, `${descriptor.name} 校验失败：${JSON.stringify(verdict.errors)}`)
    assert.equal(descriptor.tool, 'linux_term_exec')
  }
})

test('契约版本与 surface 元信息（业务 app 不自挂握手端点）', async (t) => {
  const { wb, json } = await setup(t)
  assert.equal(LINUX_CONTRACT_VERSION, '0.2.0')
  assert.equal(wb.surface.embedPath, MOUNT_PATH)
  // 表面握手由 workbench@1 适配器（os.workbench.attachSurfaceFace）统一装配，
  // 业务 app 不再自挂 /api/surface（2026-12-02 单一真源收敛）。
  assert.equal((await json('/api/surface')).status, 404)
})

test('GET /api/status：自检 + 目录 + 限额', async (t) => {
  const { wb, json, dataDir } = await setup(t)
  const status = await json('/api/status')
  assert.equal(status.status, 200)
  assert.equal(status.body.ok, true)
  assert.equal(status.body.suite, 'unkernel')
  assert.equal(status.body.domain, 'unkernel')
  assert.equal(status.body.dirs.workDir, path.join(dataDir, 'work'))
  assert.equal(status.body.dirs.guestWorkDir, '/work')
  assert.equal(status.body.limits.maxVms, 2)
  assert.equal(status.body.vm.length, 0)
  assert.equal(wb.pool.workDir, path.join(dataDir, 'work'))
})

test('只读诊断面只有一个 /api/status：/api/limits 与 /api/files 已删除（404）', async (t) => {
  const { json } = await setup(t)
  const status = await json('/api/status')
  assert.equal(status.status, 200)
  assert.equal(status.body.limits.guestWorkDir, '/work')

  // 与 status.limits 重复的 /api/limits、与终端 `ls /work` 重复的 /api/files 都不该再存在
  assert.equal((await json('/api/limits')).status, 404)
  assert.equal((await json('/api/files')).status, 404)
})

test('静态 UI 可访问；embed.js 由装配器统一挂载（业务 app 不自挂）', async (t) => {
  const { listener } = await setup(t)
  const page = await fetch(`${listener.url}/`)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Linux 沙箱/)
  // 嵌入握手客户端随 workbench@1 适配器的 surface 面一起挂，业务 app 不再自挂。
  assert.equal((await fetch(`${listener.url}/embed.js`)).status, 404)
})

test('MCP：initialize + tools/list 只暴露 linux_term_exec', async (t) => {
  const { post } = await setup(t)
  const init = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })
  assert.equal(init.status, 200)
  assert.ok(init.body.result)

  const list = await post('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  assert.equal(list.status, 200)
  assert.deepEqual(list.body.result.tools.map((tool) => tool.name), ['linux_term_exec'])
})
