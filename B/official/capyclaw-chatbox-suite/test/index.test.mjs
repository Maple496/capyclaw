import assert from 'node:assert/strict'
import test from 'node:test'

import { apply, __chatboxInternals as inner, name, inject } from '../index.js'

const { PREFIX, contentText, bubblesFromEvents, sessionFromPath, readState, sendMessage, pageHtml } = inner

function fakeCtx(services = {}) {
  const routes = []
  const ctx = {
    routes,
    effects: [],
    get(key) {
      return services[key]
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const at = routes.indexOf(route)
          if (at >= 0) routes.splice(at, 1)
        }
      },
      getOrigin: () => 'http://127.0.0.1:5337',
    },
    effect(fn) {
      ctx.effects.push(fn)
      return () => {}
    },
  }
  return ctx
}

test('名字与服务注入', () => {
  assert.equal(name, 'chatbox-suite')
  assert.deepEqual(inject, ['webServer'])
  assert.equal(PREFIX, '/capyclaw/chatbox')
})

test('正文只取文本片段', () => {
  assert.equal(contentText([{ type: 'text', text: '甲' }, { type: 'text', text: '乙' }]), '甲\n乙')
  assert.equal(contentText([{ type: 'image' }]), '[图片]')
  assert.equal(contentText('字符串也行'), '字符串也行')
  assert.equal(contentText(undefined), '')
})

test('活会话：deriveMessages 变成气泡', async () => {
  const ctx = fakeCtx({
    sessions: {
      get: () => ({
        running: true,
        deriveMessages: () => [
          { role: 'user', content: [{ type: 'text', text: '在吗' }] },
          { role: 'tool', content: [{ type: 'text', text: '不该出现' }] },
          { role: 'assistant', content: [{ type: 'text', text: '在' }] },
        ],
      }),
    },
  })
  const state = await readState(ctx, 'session-1')
  assert.equal(state.ok, true)
  assert.equal(state.live, true)
  assert.equal(state.running, true)
  assert.deepEqual(state.messages.map((one) => `${one.role}:${one.text}`), ['user:在吗', 'assistant:在'])
})

test('冷会话：退到日志事件', async () => {
  const ctx = fakeCtx({
    sessions: { get: () => undefined },
    sessionQuery: {
      listEvents: async () => [
        { type: 'user/message', data: { content: [{ type: 'text', text: '早' }] } },
        { type: 'tool/result', data: {} },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '早，开工' }] } } },
      ],
    },
  })
  const state = await readState(ctx, 'session-2')
  assert.equal(state.live, false)
  assert.deepEqual(state.messages.map((one) => one.text), ['早', '早，开工'])
})

test('读不到会话就如实报错，不假装空会话', async () => {
  const state = await readState(fakeCtx({}), 'session-3')
  assert.equal(state.ok, false)
  assert.match(state.error, /sessionQuery/)
  assert.equal((await readState(fakeCtx({}), '')).ok, false)
})

test('发送走 agents.followup，内容与来源都对', async () => {
  const calls = []
  const ctx = fakeCtx({ agents: { get: () => ({ followup: async (input) => calls.push(input) }) } })
  const result = await sendMessage(ctx, 'session-4', '  你好  ')
  assert.equal(result.ok, true)
  assert.equal(result.via, 'followup')
  assert.deepEqual(calls[0], { content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })
})

test('没有 agents 时退到 sessionController.prompt', async () => {
  const calls = []
  const ctx = fakeCtx({ sessionController: { prompt: async (request) => calls.push(request) } })
  const result = await sendMessage(ctx, 'session-5', '走了退路')
  assert.equal(result.via, 'prompt')
  assert.equal(calls[0].sessionId, 'session-5')
  assert.match(calls[0].requestId, /^chatbox-/)
})

test('两条通道都没有就报错', async () => {
  await assert.rejects(() => sendMessage(fakeCtx({}), 'session-6', '在吗'), /发不出去/)
  await assert.rejects(() => sendMessage(fakeCtx({}), 'session-6', '   '), /空的/)
  await assert.rejects(() => sendMessage(fakeCtx({}), '', '在吗'), /缺少 session/)
})

test('路由：两个 API 精确匹配 + 面向前缀 + 无斜杠重定向', () => {
  const ctx = fakeCtx({})
  apply(ctx)
  const exact = ctx.routes.filter((one) => one.kind === 'exact').map((one) => one.path).sort()
  assert.deepEqual(exact, [PREFIX, `${PREFIX}/api/send`, `${PREFIX}/api/state`].sort())
  assert.equal(ctx.routes.filter((one) => one.kind === 'prefix').length, 1)
  assert.equal(ctx.routes.find((one) => one.kind === 'prefix').path, PREFIX)
})

test('卸载时把四条路由都释放掉', () => {
  const ctx = fakeCtx({})
  apply(ctx)
  assert.equal(ctx.routes.length, 4)
  /* cordis 的 effect(fn)：fn 立刻执行，返回的才是释放器。 */
  for (const fn of ctx.effects) fn()()
  assert.equal(ctx.routes.length, 0)
})

test('会话既能在路径里也能在 query 里', () => {
  assert.equal(sessionFromPath('/capyclaw/chatbox/s/session-abc/'), 'session-abc')
  assert.equal(sessionFromPath('/capyclaw/chatbox/'), '')
})

test('页面：自带轮询、发送、按系统深浅色', () => {
  const html = pageHtml()
  assert.match(html, /<!doctype html>/)
  assert.match(html, /var BASE = '\/capyclaw\/chatbox'/)
  assert.match(html, /BASE \+ '\/api\/state\?session='/)
  assert.match(html, /BASE \+ '\/api\/send'/)
  assert.match(html, /prefers-color-scheme: dark/)
  assert.match(html, /Shift\+Enter/)
  assert.match(html, /content-type/)
})

test('事件映射跳过没有正文的事件', () => {
  const rows = bubblesFromEvents([
    { type: 'user/message', data: { content: [] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '只有这句' }] } } },
  ])
  assert.deepEqual(rows.map((one) => one.text), ['只有这句'])
})
