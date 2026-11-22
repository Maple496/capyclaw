/**
 * 会话归属 P1 回归：
 *   门面请求内钉住——首次访问解析一次 store，请求中途 active 被翻转也不改向（杜绝跨会话写）
 *   /activate 的校验谓词 normalizeSessionId：空/非法 → ''（路由据此回 400，不静默回落旧 active）
 *
 * 注：/activate 路由本体依赖构建期注入的 server/infra/http.mjs 快照，源码态不可直接 import；
 * 这里测它用的校验谓词（与路由 `if (!normalizeSessionId(candidate)) 400` 同一函数）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { SessionStores, createSessionStoreFacade, normalizeSessionId } from '../src/server/store/sessions.mjs'
import { runWithSession, sessionContext } from '../src/server/session-context.mjs'

const mkStores = () => new SessionStores({ hostDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-pin-')), backend: 'file' })

test('门面请求内钉住：active 中途翻转不改向同一请求的写入', () => {
  const stores = mkStores()
  const facade = createSessionStoreFacade(stores)
  runWithSession('sess-a', () => {
    void facade.anyProp                 // 首次访问 → 钉住当前会话 sess-a
    const ctx = sessionContext()
    const pinned = ctx.pinned
    assert.ok(pinned, '首次访问必须钉住一个 store')
    assert.equal(pinned, stores.forSession('sess-a'))
    stores.setActive('sess-b')          // 别的窗口翻转 active
    void facade.otherProp               // 后续访问必须复用钉住的 store
    assert.equal(ctx.pinned, pinned, '请求中途 active 翻转不得改向')
    assert.equal(ctx.pinned, stores.forSession('sess-a'))
  })
  assert.equal(sessionContext(), null, '请求外无上下文')
})

test('空 sid 的工具调用也建立上下文并钉住 active-at-call-start', () => {
  const stores = mkStores()
  stores.setActive('sess-x')
  const facade = createSessionStoreFacade(stores)
  runWithSession('', () => {
    void facade.anyProp
    const pinned = sessionContext().pinned
    assert.equal(pinned, stores.forSession('sess-x'))
    stores.setActive('sess-y')
    void facade.more
    assert.equal(sessionContext().pinned, pinned, 'MCP 空 sid 调用也不得被中途翻转改向')
  })
})

test('/activate 校验谓词：空/非法 sessionId 归一为空（路由回 400），合法保留', () => {
  assert.equal(normalizeSessionId(''), '')
  assert.equal(normalizeSessionId(undefined), '')
  assert.equal(normalizeSessionId('../evil'), '', '路径穿越形态必须拒绝')
  assert.equal(normalizeSessionId('a/b'), '', '含分隔符拒绝')
  assert.equal(normalizeSessionId('sess-good'), 'sess-good')
})