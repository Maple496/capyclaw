/**
 * 「连不上要说为什么」的回归测试。
 *
 * 现场：页面壳装起来了、PPTist 也 mount 了，可桥的 owner 一直是空、
 * healthz 里 editorConnected=false，编辑器里显示的是内置示例稿。
 * 客户端把 claim / restore 的异常一律吞掉（`catch { return false }`），
 * 于是页面上只有一扇「正在装载编辑器…」的 veil 或者一份别人的稿子，
 * 用户和 agent 都拿不到任何线索。这里钉住：失败必须落到 note() 上。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createEditorClient } from '../src/client/index.mjs'

function makeClient({ api, intervals = {} } = {}) {
  const notes = []
  const statuses = []
  const adapter = {
    load: async () => {},
    dump: async () => ({ pages: [] }),
    apply: async () => 0,
  }
  const client = createEditorClient({
    api: api || (async () => ({})),
    clientId: 'test-client',
    adapter,
    storage: null,
    intervals: { claimRetryMs: 1, ...intervals },
    onStatus: (text, kind) => statuses.push({ text, kind }),
    onNote: (message, kind) => notes.push({ message, kind }),
  })
  return { client, notes, statuses }
}

const noteText = (notes) => notes.map((one) => one.message).join(' | ')

test('restore 失败要把原因写到 note 上，而不是安静地留着示例稿', async () => {
  const { client, notes } = makeClient({
    api: async () => {
      throw new Error('Failed to fetch')
    },
  })
  const doc = await client.restore()
  assert.equal(doc, null)
  assert.match(noteText(notes), /读取服务端文档失败/)
  assert.match(noteText(notes), /Failed to fetch/)
  assert.match(noteText(notes), /示例文档/)
})

test('claim 失败原因要留下来（能被后续提示复用）', async () => {
  const { client } = makeClient({
    api: async (path) => {
      if (path === '/claim') throw new Error('HTTP 401')
      return {}
    },
  })
  assert.equal(await client.claim(true), false)
  assert.equal(client.state.lastClaimError, 'HTTP 401')
})

test('claim 被服务端拒绝时，用回包里的 error 说明原因', async () => {
  const { client } = makeClient({
    api: async () => ({ ok: false, error: '租约被别的窗口占着' }),
  })
  assert.equal(await client.claim(true), false)
  assert.equal(client.state.lastClaimError, '租约被别的窗口占着')
})

test('ensureLinked 重试期间也要报一次原因，连上之后能返回', async () => {
  let attempts = 0
  const { client, notes, statuses } = makeClient({
    api: async (path) => {
      if (path !== '/claim') return {}
      attempts += 1
      if (attempts < 3) throw new Error('ECONNREFUSED')
      return { ok: true, owner: 'test-client' }
    },
  })
  await client.ensureLinked()
  assert.equal(attempts, 3)
  assert.match(noteText(notes), /链接编辑器失败（第 1 次）/)
  assert.match(noteText(notes), /ECONNREFUSED/)
  assert.ok(statuses.some((one) => one.kind === 'warn'))
})

test('连上之后 claim 会清掉上一次的失败原因', async () => {
  let fail = true
  const { client } = makeClient({
    api: async () => (fail ? { ok: false, error: '还没准备好' } : { ok: true }),
  })
  await client.claim(true)
  assert.equal(client.state.lastClaimError, '还没准备好')
  fail = false
  assert.equal(await client.claim(true), true)
  assert.equal(client.state.lastClaimError, '')
})

test('activate 不会把 restore 写下的失败原因抹掉', async () => {
  const { client, notes } = makeClient({
    api: async (path) => {
      if (path === '') throw new Error('bridge 404')
      return {}
    },
  })
  await client.restore()
  await client.activate()
  client.stop()
  assert.match(noteText(notes), /bridge 404/)
})
