/**
 * F2 每会话引擎（会话隔离）单元测试：不拉真浏览器，注入假工厂，
 * 用 hostDir 当标记证明「哪个会话拿到了哪个引擎」。
 *
 * 钉三件事：
 *   1. 会话 → 引擎 一一对应（各落 <hostDir>/sessions/<sid>/profile，互不共用标签页）；
 *   2. 解析时机是**调用发生时**（工具端口经 ALS 现场取当前会话的引擎）；
 *   3. 生命周期：同会话缓存一次创建、closeAll 全关、创建失败不缓存坏结果。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createSessionEngines, normalizeSessionId,
} from '../src/server/session-engines.mjs'
import { createKernelPorts, setEngine } from '../src/mcp/tools/kernel/ports.mjs'
import { runWithSession } from '@capyclaw/document-workbench/session-context'

const SID_A = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const SID_B = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'

function tmpHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-engines-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 假引擎工厂：把收到的 hostDir 记在引擎上，close() 只打标记。 */
function fakeFactory(log = []) {
  const factory = async ({ hostDir, config }) => {
    log.push(hostDir)
    const engine = {
      hostDir,
      config,
      closed: false,
      status: () => ({ running: false, hostDir, profile: path.basename(hostDir) }),
      actionLog: () => [],
      close: async () => { engine.closed = true; return { closed: true } },
    }
    return engine
  }
  factory.log = log
  return factory
}

test('每会话一个引擎：不同会话各拿自己的引擎与 profile 目录', async (t) => {
  const home = tmpHome(t)
  const factory = fakeFactory()
  const engines = createSessionEngines({ hostDir: home, config: { headless: true }, createEngine: factory })

  const a = await engines.forSession(SID_A)
  const b = await engines.forSession(SID_B)
  assert.notEqual(a, b, '不同会话不共用引擎（否则标签页/登录态会串）')
  assert.equal(a.hostDir, path.join(home, 'sessions', SID_A))
  assert.equal(b.hostDir, path.join(home, 'sessions', SID_B))
  assert.deepEqual(factory.log, [a.hostDir, b.hostDir], '每个会话只创建一次')
})

test('同会话复用：并发首请求共享同一次创建（缓存 Promise 不重复拉起）', async (t) => {
  const home = tmpHome(t)
  const factory = fakeFactory()
  const engines = createSessionEngines({ hostDir: home, createEngine: factory })

  const [first, second] = await Promise.all([
    engines.forSession(SID_A),
    engines.forSession(SID_A),
  ])
  assert.equal(first, second, '并发首请求拿到同一个引擎')
  assert.equal(factory.log.length, 1, '只创建一次')
})

test('无会话身份 / 非法会话 id → 落 default（standalone 行为与旧单引擎一致）', async (t) => {
  const home = tmpHome(t)
  const factory = fakeFactory()
  const engines = createSessionEngines({ hostDir: home, createEngine: factory })

  const dflt = await engines.forSession('')
  assert.equal(dflt.hostDir, path.join(home, 'sessions', 'default'))
  const illegal = await engines.forSession('../etc/passwd')
  assert.equal(illegal, dflt, '非法 id 不当目录名用，落 default')
  assert.equal(normalizeSessionId(SID_A), SID_A)
  assert.equal(normalizeSessionId('a/b'), '')
})

test('工具端口按「调用发生时」的当前会话解析引擎（ALS，异步化）', async (t) => {
  const home = tmpHome(t)
  const engines = createSessionEngines({ hostDir: home, createEngine: fakeFactory() })
  /* relay 的绑定方式：解析器而非实例 —— 每次调用现场解析。 */
  setEngine(() => engines.current())

  const ports = createKernelPorts({ serverBaseUrl: 'http://127.0.0.1:1' })
  t.after(() => setEngine(null))

  const inA = await runWithSession(SID_A, () => ports.engine.status())
  const inB = await runWithSession(SID_B, () => ports.engine.status())
  const noSession = await ports.engine.status()
  assert.equal(inA.hostDir, path.join(home, 'sessions', SID_A))
  assert.equal(inB.hostDir, path.join(home, 'sessions', SID_B))
  assert.equal(noSession.hostDir, path.join(home, 'sessions', 'default'))
  assert.deepEqual(new Set(engines.sessions()), new Set([SID_A, SID_B, 'default']))
})

test('closeAll：关掉所有已创建引擎并清缓存（停服不留僵尸浏览器）', async (t) => {
  const home = tmpHome(t)
  const engines = createSessionEngines({ hostDir: home, createEngine: fakeFactory() })
  const a = await engines.forSession(SID_A)
  const b = await engines.forSession(SID_B)

  await engines.closeAll()
  assert.equal(a.closed, true)
  assert.equal(b.closed, true)
  assert.deepEqual(engines.sessions(), [], '缓存清空')
  /* 关掉后再来一次请求应重新创建，而不是复用已关闭的引擎。 */
  const again = await engines.forSession(SID_A)
  assert.notEqual(again, a)
  assert.equal(again.closed, false)
})

test('创建失败不缓存坏 Promise：同一会话下次请求可重试', async (t) => {
  const home = tmpHome(t)
  let attempts = 0
  const flaky = async ({ hostDir }) => {
    attempts += 1
    if (attempts === 1) throw new Error('浏览器启动失败（模拟）')
    return { hostDir, close: async () => {} }
  }
  const engines = createSessionEngines({ hostDir: home, createEngine: flaky })

  await assert.rejects(() => engines.forSession(SID_A), /浏览器启动失败/)
  const engine = await engines.forSession(SID_A)
  assert.equal(engine.hostDir, path.join(home, 'sessions', SID_A))
  assert.equal(attempts, 2, '失败后重试真的重新创建')
})

test('缺少 hostDir 直接报错（每会话引擎必须有落盘根）', () => {
  assert.throws(() => createSessionEngines({}), /hostDir/)
})
