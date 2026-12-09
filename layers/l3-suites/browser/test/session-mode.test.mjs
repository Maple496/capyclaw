/**
 * F3 会话模式锁的 Browser 端：真实 works.db + 真实工具面 kind 判定。
 *
 * Browser 桥没有文档模型（bridge model:null），所以只有「工具写闸」一道路径：
 * 非 read 工具执行前认领本会话为 browser，已固化为别的工作台则硬拒。
 * 这里钉：
 *   1. 写闸复用真实 TOOL_META.kind（不是另抄一份名单）；
 *   2. 真库语义：首写固化、异种类硬拒且不改既有固化、read 放行；
 *   3. 互斥是双向的：浏览器固化后，同一会话再认领 ppt/canvas 会被拒。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openSessionState } from '@capyclaw/plugin-kit/store/session-state'
import {
  createSessionModeRegistry, bindToolsToSessionMode, assertSessionMode,
} from '@capyclaw/document-workbench/session-mode'
import { bindToolsToCallerSession, currentSession } from '@capyclaw/document-workbench/session-context'
import { TOOL_META, TOOL_IMPL } from '../src/mcp/tools/index.mjs'

const SID_A = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const SID_B = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'

function newStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-mode-'))
  const workStore = openSessionState({ dir })
  t.after(() => { workStore.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  return workStore
}

/** 真工具面 + 只替换实现体：写闸的「包哪些工具」完全由真实 TOOL_META.kind 决定。 */
function realRegistry(calls) {
  const impls = {}
  for (const name of Object.keys(TOOL_IMPL)) {
    impls[name] = async () => { calls.push(name) }
  }
  return { TOOL_META, TOOL_IMPL: impls }
}

const writeTools = Object.keys(TOOL_META).filter((name) => TOOL_META[name].kind !== 'read')
const readTools = Object.keys(TOOL_META).filter((name) => TOOL_META[name].kind === 'read')
const call = (exec) => ({ agent: { session: { id: exec } } })

test('写闸复用真实 TOOL_META.kind：只包非 read 工具，read 原样放行', (t) => {
  const workStore = newStore(t)
  const registry = realRegistry([])
  bindToolsToSessionMode(registry, { kind: 'browser', modeRegistry: createSessionModeRegistry(() => workStore), currentSession })

  assert.equal(Object.keys(TOOL_META).length, 18, '工具面仍是 18 个')
  assert.ok(writeTools.length > 0 && readTools.length > 0, '两种 kind 都存在')
  for (const name of writeTools) assert.equal(registry.TOOL_IMPL[name].__modeBound, true, name)
  for (const name of readTools) assert.equal(registry.TOOL_IMPL[name].__modeBound, undefined, name)
})

test('真库：首写把会话固化为 browser；再写同样放行', async (t) => {
  const workStore = newStore(t)
  const calls = []
  const registry = realRegistry(calls)
  bindToolsToSessionMode(registry, { kind: 'browser', modeRegistry: createSessionModeRegistry(() => workStore), currentSession })
  bindToolsToCallerSession(registry)

  const [first] = writeTools
  await registry.TOOL_IMPL[first]({}, call(SID_A))
  assert.equal(workStore.getSessionMode(SID_A).kind, 'browser', '首次写入即固化')
  assert.deepEqual(calls, [first])

  /* 同一会话后续写入不重复认领、也不报错。 */
  const status = assertSessionMode(SID_A, 'browser', createSessionModeRegistry(() => workStore))
  assert.equal(status.fresh, false, '第二次是 already-claimed 而非 fresh')
  await registry.TOOL_IMPL[first]({}, call(SID_A))
  assert.deepEqual(calls, [first, first])
})

test('真库：会话已被 ppt 固化 → browser 写硬拒 SESSION_MODE_LOCKED，read 仍放行', async (t) => {
  const workStore = newStore(t)
  workStore.claimSessionMode(SID_B, 'ppt', 'wb_ppt')
  const calls = []
  const registry = realRegistry(calls)
  bindToolsToSessionMode(registry, { kind: 'browser', modeRegistry: createSessionModeRegistry(() => workStore), currentSession })
  bindToolsToCallerSession(registry)

  const [firstWrite] = writeTools
  const [firstRead] = readTools

  await assert.rejects(
    () => registry.TOOL_IMPL[firstWrite]({}, call(SID_B)),
    (error) => error.code === 'SESSION_MODE_LOCKED'
      && error.lockedTo === 'ppt'
      && /ppt/.test(error.message)
      && /请新开一个会话/.test(error.message),
  )
  assert.deepEqual(calls, [], '被拒时实现不执行（不会去动浏览器）')
  assert.equal(workStore.getSessionMode(SID_B).kind, 'ppt', '硬拒不改既有固化')

  await registry.TOOL_IMPL[firstRead]({}, call(SID_B))
  assert.deepEqual(calls, [firstRead], '读不受限')
})

test('互斥双向：浏览器固化后，同一会话认领 ppt/canvas 都被拒', async (t) => {
  const workStore = newStore(t)
  const registry = realRegistry([])
  bindToolsToSessionMode(registry, { kind: 'browser', modeRegistry: createSessionModeRegistry(() => workStore), currentSession })
  bindToolsToCallerSession(registry)

  await registry.TOOL_IMPL[writeTools[0]]({}, call(SID_A))
  assert.equal(workStore.getSessionMode(SID_A).kind, 'browser')

  /* 另两个桥走同一条 work-store 认领（editor claim / 工具写闸），因此这里是真互斥。 */
  for (const other of ['ppt', 'canvas']) {
    const result = workStore.claimSessionMode(SID_A, other, 'other-bridge')
    assert.equal(result.ok, false, other)
    assert.equal(result.lockedTo, 'browser', other)
  }
})

test('无会话身份（MCP 传输形态）→ 守卫跳过，不认领也不报错', async (t) => {
  const workStore = newStore(t)
  const calls = []
  const registry = realRegistry(calls)
  bindToolsToSessionMode(registry, { kind: 'browser', modeRegistry: createSessionModeRegistry(() => workStore), currentSession })
  bindToolsToCallerSession(registry)

  const [firstWrite] = writeTools
  await registry.TOOL_IMPL[firstWrite]({}, {})
  assert.deepEqual(calls, [firstWrite], '无会话时照常执行')
  assert.equal(workStore.getSessionMode(''), null, '不产生空 id 的固化记录')
})

test('无作品底座（standalone dev）→ 守卫跳过（不启用，不因缺库而挡写）', async () => {
  const calls = []
  const registry = realRegistry(calls)
  bindToolsToSessionMode(registry, { kind: 'browser', modeRegistry: createSessionModeRegistry(() => null), currentSession })
  bindToolsToCallerSession(registry)

  await registry.TOOL_IMPL[writeTools[0]]({}, call(SID_A))
  assert.deepEqual(calls, [writeTools[0]])
})
