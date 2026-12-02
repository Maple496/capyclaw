import './_isolated-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  registerWithDsh, createToolDispatcher, defineTool, defineCapability, createRegistry,
} from '../src/index.mjs'

/* 假 ctx：记录注册项与反注册调用；failOn 可让第 N 次 register 抛错（测全有或全无）。 */
function fakeCtx({ failOn = null } = {}) {
  const registered = []
  const disposed = []
  let n = 0
  return {
    registered,
    disposed,
    ctx: {
      tools: {
        register: (tool) => {
          n += 1
          if (failOn && n === failOn) throw new Error(`register 失败 #${n}`)
          registered.push(tool)
          return () => { disposed.push(tool.name) }
        },
      },
    },
  }
}

const textOf = (value) => value.content.map((c) => c.text).join('')

test('原生工具注册后仍能拿到 DSH 的执行上下文', async () => {
  const seen = []
  const registry = {
    TOOLS: [{ name: 'demo_tool', description: '演示', inputSchema: { type: 'object', properties: {} } }],
    TOOL_IMPL: { demo_tool: (args, exec) => { seen.push({ args, exec }); return { text: 'done' } } },
  }
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, registry)
  assert.equal(registered.length, 1)
  const exec = { agent: { session: { id: 'session-abc' } } }
  const value = await registered[0].execute({ x: 1 }, exec)
  /* 多会话工作台全靠这个 exec：registerWithDsh 必须把它原样交给实现。 */
  assert.deepEqual(seen[0].args, { x: 1 })
  assert.equal(seen[0].exec, exec)
  /* 返回值已归一为 MCP content 形态（两面一致）。 */
  assert.equal(textOf(value), 'done')
})

test('没有执行上下文时也照常工作（MCP 传输形态）', async () => {
  const seen = []
  const registry = {
    TOOLS: [{ name: 'demo_tool', inputSchema: { type: 'object', properties: {} } }],
    TOOL_IMPL: { demo_tool: (args, exec) => { seen.push({ args, exec }); return { text: 'done' } } },
  }
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, registry)
  const value = await registered[0].execute({ x: 2 })
  assert.deepEqual(seen[0].args, { x: 2 })
  assert.equal(seen[0].exec, undefined)
  assert.equal(textOf(value), 'done')
})

test('缺少实现时报错，而不是注册一个空工具', () => {
  const { ctx } = fakeCtx()
  assert.throws(
    () => registerWithDsh(ctx, { TOOLS: [{ name: 'missing' }], TOOL_IMPL: {} }),
    /工具缺少实现 missing/,
  )
})

/* ---- B 轴 P0-1：工具自报 isError:true 必须在原生面 throw（DSH 成功恒 isError:false） ---- */

test('P0-1 工具返回 isError:true（content 形态）→ execute 抛错走 DSH 失败路径', async () => {
  const registry = {
    TOOLS: [{ name: 'fail_tool', inputSchema: { type: 'object', properties: {} } }],
    TOOL_IMPL: { fail_tool: () => ({ content: [{ type: 'text', text: 'boom' }], isError: true }) },
  }
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, registry)
  await assert.rejects(() => registered[0].execute({}), /boom/)
})

test('P0-1 工具返回 {text,isError:true} → 同样抛错且保留失败文案', async () => {
  const registry = {
    TOOLS: [{ name: 'fail_tool', inputSchema: { type: 'object', properties: {} } }],
    TOOL_IMPL: { fail_tool: () => ({ text: '失败原因', isError: true }) },
  }
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, registry)
  await assert.rejects(() => registered[0].execute({}), /失败原因/)
})

test('P0-1 isError:false 的成功结果照常返回，不误伤', async () => {
  const registry = {
    TOOLS: [{ name: 'ok_tool', inputSchema: { type: 'object', properties: {} } }],
    TOOL_IMPL: { ok_tool: () => ({ content: [{ type: 'text', text: 'fine' }], isError: false }) },
  }
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, registry)
  const value = await registered[0].execute({})
  assert.equal(textOf(value), 'fine')
})

/* ---- B 轴 P0-2：execute 恒返回 object，output.schema(object) 恒满足；render 出 content ---- */

test('P0-2 纯字符串返回 → 归一为 content object，schema 不再冲突', async () => {
  const registry = {
    TOOLS: [{ name: 'str_tool', inputSchema: { type: 'object', properties: {} } }],
    TOOL_IMPL: { str_tool: () => 'hello' },
  }
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, registry)
  const value = await registered[0].execute({})
  assert.equal(typeof value, 'object')
  assert.ok(Array.isArray(value.content))
  assert.equal(textOf(value), 'hello')
  assert.deepEqual(registered[0].output.render({}, value), [{ type: 'text', text: 'hello' }])
})

test('P0-2 undefined / 普通对象返回 → 空 text / JSON，不再是裸值或 INVALID_TOOL_OUTPUT', async () => {
  const registry = {
    TOOLS: [
      { name: 'void_tool', inputSchema: { type: 'object', properties: {} } },
      { name: 'obj_tool', inputSchema: { type: 'object', properties: {} } },
    ],
    TOOL_IMPL: { void_tool: () => undefined, obj_tool: () => ({ a: 1 }) },
  }
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, registry)
  const voidValue = await registered[0].execute({})
  assert.equal(textOf(voidValue), '')
  const objValue = await registered[1].execute({})
  assert.equal(textOf(objValue), '{"a":1}')
})

/* ---- B 轴 P0-6：注册全有或全无，失败不留部分注册 ---- */

test('P0-6 第二个工具缺实现 → 抛错且已注册的第一个被反注册', () => {
  const { ctx, disposed } = fakeCtx()
  const registry = {
    TOOLS: [{ name: 'first' }, { name: 'second' }],
    TOOL_IMPL: { first: () => ({ text: 'x' }) },
  }
  assert.throws(() => registerWithDsh(ctx, registry), /工具缺少实现 second/)
  assert.deepEqual(disposed, ['first'])
})

test('P0-6 ctx.tools.register 中途抛错 → 已注册的全部反注册后再抛', () => {
  const { ctx, disposed } = fakeCtx({ failOn: 2 })
  const registry = {
    TOOLS: [{ name: 'first' }, { name: 'second' }],
    TOOL_IMPL: { first: () => ({ text: 'x' }), second: () => ({ text: 'y' }) },
  }
  assert.throws(() => registerWithDsh(ctx, registry), /register 失败 #2/)
  assert.deepEqual(disposed, ['first'])
})

test('P0-6 成功注册后返回的 disposer 能反注册全部工具', () => {
  const { ctx, disposed } = fakeCtx()
  const registry = {
    TOOLS: [{ name: 'a' }, { name: 'b' }],
    TOOL_IMPL: { a: () => ({ text: 'x' }), b: () => ({ text: 'y' }) },
  }
  const dispose = registerWithDsh(ctx, registry)
  dispose()
  assert.deepEqual(disposed, ['a', 'b'])
})

/* ---- 真实 createRegistry（不是假双参 registry）端到端 ---- */

test('真实 createRegistry + registerWithDsh：字符串结果归一、失败 throw', async () => {
  const cap = defineCapability({
    id: 'demo',
    title: '演示',
    tools: [
      defineTool({ name: 'real_str', handler: () => 'real-result' }),
      defineTool({ name: 'real_fail', handler: () => ({ content: [{ type: 'text', text: 'real-boom' }], isError: true }) }),
    ],
  })
  const registry = createRegistry([cap])
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, registry)
  assert.equal(registered.length, 2)
  const byName = Object.fromEntries(registered.map((t) => [t.name, t]))
  assert.equal(textOf(await byName.real_str.execute({})), 'real-result')
  await assert.rejects(() => byName.real_fail.execute({}), /real-boom/)
})

/* ---- B 轴 P0-5：dispatcher 与 MCP 面同一归一化，不丢 'ok' ---- */

test('P0-5 dispatcher 保留纯字符串 / 空 text / 普通对象，不丢成 ok', async () => {
  const tools = [{ name: 't', inputSchema: { type: 'object', properties: {} } }]
  const cases = [
    ['plain-result', 'plain-result'],
    ['', ''],
    [{ text: '' }, ''],
    [{ text: 'kept' }, 'kept'],
    [{ a: 1 }, '{"a":1}'],
    [undefined, ''],
  ]
  for (const [ret, expected] of cases) {
    const dispatcher = createToolDispatcher({ tools, callTool: async () => ret })
    const out = await dispatcher.callTool('t', {})
    assert.equal(textOf(out), expected, `返回 ${JSON.stringify(ret)} 应归一为 ${JSON.stringify(expected)}`)
  }
})

test('P0-5 dispatcher 透传 content 与 isError', async () => {
  const tools = [{ name: 't', inputSchema: { type: 'object', properties: {} } }]
  const dispatcher = createToolDispatcher({
    tools,
    callTool: async () => ({ content: [{ type: 'text', text: 'err' }], isError: true }),
  })
  const out = await dispatcher.callTool('t', {})
  assert.equal(out.isError, true)
  assert.equal(textOf(out), 'err')
})

/* ---- 图像准入（2026-11-22 会话中断根因）：裸 base64 图像块必须持久化成 attachment ref ---- */

const JPEG_B64 = Buffer.from('fake-jpeg-bytes').toString('base64')

/* 假 AttachmentStore：记录 saveImage 入参，返回一个形状合规的 ImageAttachmentRef。 */
function fakeAttachments({ fail = null } = {}) {
  const calls = []
  return {
    calls,
    store: {
      saveImage: async (input) => {
        calls.push(input)
        if (fail) throw Object.assign(new Error(fail.message), { code: fail.code })
        return {
          attachmentId: 'sha256:deadbeef', mediaType: input.mediaType,
          bytes: input.data.byteLength, width: 8, height: 6,
          ...(input.name ? { name: input.name } : {}),
        }
      },
    },
  }
}

const imgRegistry = (ret) => ({
  TOOLS: [{ name: 'shot', inputSchema: { type: 'object', properties: {} } }],
  TOOL_IMPL: { shot: () => ret },
})

test('图像准入：exec.agent.ctx 上的 attachments 把裸图块转成 attachment ref', async () => {
  const { calls, store } = fakeAttachments()
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, imgRegistry({
    content: [
      { type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' },
      { type: 'text', text: 'path=/tmp/frame.jpg' },
    ],
  }))
  const exec = { agent: { session: { id: 's' }, ctx: { get: (n) => (n === 'attachments' ? store : undefined) } } }
  const value = await registered[0].execute({}, exec)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].mediaType, 'image/jpeg')
  assert.deepEqual(Buffer.from(calls[0].data), Buffer.from('fake-jpeg-bytes'))
  assert.equal(value.content[0].type, 'image')
  assert.equal(value.content[0].attachment.attachmentId, 'sha256:deadbeef')
  assert.equal(value.content[0].data, undefined, '准入后不得再保留裸 base64')
  assert.deepEqual(value.content[1], { type: 'text', text: 'path=/tmp/frame.jpg' })
  /* render 与 execute 一致：模型面拿到的也是 attachment ref。 */
  assert.deepEqual(registered[0].output.render({}, value), value.content)
})

test('图像准入：exec 无 ctx 时回退到注册 ctx 的 attachments', async () => {
  const { calls, store } = fakeAttachments()
  const { ctx, registered } = fakeCtx()
  ctx.get = (n) => (n === 'attachments' ? store : undefined)
  registerWithDsh(ctx, imgRegistry({ content: [{ type: 'image', data: JPEG_B64, mimeType: 'image/png' }] }))
  const value = await registered[0].execute({}, { agent: { session: { id: 's' } } })
  assert.equal(calls.length, 1)
  assert.equal(value.content[0].attachment.mediaType, 'image/png')
})

test('图像准入：无 attachments 服务时降级为 text，绝不留下裸图块毒化会话', async () => {
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, imgRegistry({ content: [{ type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' }] }))
  const value = await registered[0].execute({}, { agent: { session: { id: 's' } } })
  assert.equal(value.content.length, 1)
  assert.equal(value.content[0].type, 'text')
  assert.match(value.content[0].text, /image omitted/)
  assert.ok(!value.content.some((b) => b.type === 'image' && !b.attachment))
})

test('图像准入：saveImage 失败时降级为 text 并保留其余块', async () => {
  const { store } = fakeAttachments({ fail: { code: 'IMAGES_TOO_LARGE', message: 'too big' } })
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, imgRegistry({
    content: [
      { type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' },
      { type: 'text', text: 'kept' },
    ],
  }))
  const exec = { agent: { session: { id: 's' }, ctx: { get: () => store } } }
  const value = await registered[0].execute({}, exec)
  assert.equal(value.content[0].type, 'text')
  assert.match(value.content[0].text, /IMAGES_TOO_LARGE/)
  assert.deepEqual(value.content[1], { type: 'text', text: 'kept' })
})

test('图像准入：已带 attachment 的图块原样透传，不重复落盘', async () => {
  const { calls, store } = fakeAttachments()
  const ref = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, imgRegistry({ content: [{ type: 'image', attachment: ref }] }))
  const exec = { agent: { session: { id: 's' }, ctx: { get: () => store } } }
  const value = await registered[0].execute({}, exec)
  assert.equal(calls.length, 0)
  assert.deepEqual(value.content[0], { type: 'image', attachment: ref })
})

test('图像准入：纯文本结果零开销，不调用 saveImage', async () => {
  const { calls, store } = fakeAttachments()
  const { ctx, registered } = fakeCtx()
  registerWithDsh(ctx, imgRegistry({ text: 'no image here' }))
  const exec = { agent: { session: { id: 's' }, ctx: { get: () => store } } }
  const value = await registered[0].execute({}, exec)
  assert.equal(calls.length, 0)
  assert.equal(textOf(value), 'no image here')
})

test('图像准入：MCP dispatcher 面保留 wire 形态 {data,mimeType}，不做准入', async () => {
  const tools = [{ name: 't', inputSchema: { type: 'object', properties: {} } }]
  const dispatcher = createToolDispatcher({
    tools,
    callTool: async () => ({ content: [{ type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' }] }),
  })
  const out = await dispatcher.callTool('t', {})
  assert.deepEqual(out.content[0], { type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' })
})