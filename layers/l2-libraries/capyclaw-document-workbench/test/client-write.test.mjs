/**
 * UI 写路径收编回归：快捷命令经服务端权威批次（POST 主端点 → runBatch），
 * 与 agent 写入同一条路径——不再本地直改后镜像回推（applyLocal 私设写路径）。
 *
 * 钉住：pushCommands 把 cmds 发到主端点（''），返回轻量回执；
 * 镜像同步交给 watch 循环，不在这里整份回推。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createEditorClient } from '../src/client/index.mjs'

function makeClient({ api } = {}) {
  const adapter = {
    load: async () => {},
    dump: async () => ({ pages: [] }),
    apply: async () => 0,
  }
  return createEditorClient({
    api: api || (async () => ({})),
    clientId: 'test-client',
    adapter,
    storage: null,
    intervals: { claimRetryMs: 1 },
    onStatus: () => {},
    onNote: () => {},
  })
}

test('pushCommands 把 cmds POST 到主端点（与 agent push 同路径），返回回执', async () => {
  const calls = []
  const receipt = { seq: 7, applied_seq: 7, applied: 1, error: '' }
  const client = makeClient({
    api: async (path, init) => {
      calls.push({ path, init })
      return receipt
    },
  })
  const cmds = [{ op: 'set-background', color: '#ffffff' }]
  const got = await client.pushCommands(cmds, '快捷栏')
  assert.deepEqual(got, receipt, '返回服务端轻量回执')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '', '主端点（POST → runBatch），不是 /state 镜像')
  assert.equal(calls[0].init.method, 'POST')
  const body = JSON.parse(calls[0].init.body)
  assert.deepEqual(body.cmds, cmds)
  assert.equal(body.title, '快捷栏')
})

test('pushCommands 不带 title 时省略该键（协议对老服务端透明）', async () => {
  let body = null
  const client = makeClient({
    api: async (path, init) => {
      body = JSON.parse(init.body)
      return { seq: 1, applied_seq: 1, applied: 1, error: '' }
    },
  })
  await client.pushCommands([{ op: 'add-slide', slide: { id: 's1' } }])
  assert.equal('title' in body, false)
  assert.equal(body.cmds.length, 1)
})

test('pushCommands 空命令也走主端点（cmds:[]），由服务端裁决', async () => {
  let body = null
  const client = makeClient({
    api: async (path, init) => {
      body = JSON.parse(init.body)
      return { seq: 0, applied_seq: 0, applied: 0, error: '' }
    },
  })
  await client.pushCommands(null)
  assert.deepEqual(body.cmds, [])
})