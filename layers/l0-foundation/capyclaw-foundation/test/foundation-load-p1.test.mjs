/**
 * foundation 加载正确性 P1 回归：
 *   raw 异步 apply 的 start 延迟到 loader start 阶段（不再 compile 即 eagerly 启动）
 *   runtime-driver 透传 restart/health.expect/timeoutMs，keepAlive 由声明推导
 *   scan 块标量 description: | / > 聚合正文 + 剥 BOM（不再把 '|' 直达 LLM）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

import { createRawAdapter } from '../lib/adapters/raw.mjs'
import { createRuntimeDriverAdapter } from '../lib/adapters/runtime-driver.mjs'
import { parseSkill } from '../lib/skill/scan.mjs'

const flush = () => new Promise((r) => setImmediate(r))

/* ---- raw：start 延迟到 start 阶段 ---- */

test('raw 异步 apply：结算只归一化，start 阶段才跑 instance.start', async () => {
  const adapter = createRawAdapter({ log: null })
  let startCalls = 0
  let disposeCalls = 0
  const impl = { apply: async () => ({ start() { startCalls += 1 }, dispose() { disposeCalls += 1 } }) }
  const entry = adapter.compile(impl, { spec: { name: 'raw-demo' }, config: {}, context: { ctx: {}, os: {} } })
  await flush(); await flush()
  assert.equal(startCalls, 0, 'apply 结算不得 eagerly 跑 start（旧实现此处已是 1）')
  await entry.start()
  assert.equal(startCalls, 1, 'start 阶段才触发 instance.start')
  await entry.dispose()
  assert.equal(disposeCalls, 1)
})

test('raw：start 阶段前就 dispose（回滚/卸载）→ instance.start 永不执行', async () => {
  const adapter = createRawAdapter({ log: null })
  let startCalls = 0
  const impl = { apply: async () => ({ start() { startCalls += 1 }, dispose() {} }) }
  const entry = adapter.compile(impl, { spec: { name: 'raw-rollback' }, config: {}, context: { ctx: {}, os: {} } })
  await entry.dispose()
  await flush(); await flush()
  assert.equal(startCalls, 0, '未进入 start 阶段就卸载，不得启动进程/监听')
})

/* ---- runtime-driver：声明透传 ---- */

function driverEntry(impl) {
  const broker = { start: async () => ({ errors: [] }), stop: async () => ({ stopped: true }) }
  const adapter = createRuntimeDriverAdapter({ host: { proc: () => broker }, config: {}, log: null })
  return adapter.compile(impl, {
    spec: { name: 'drv' }, config: {},
    context: { baseUrl: pathToFileURL(process.cwd() + '/').href, os: {} },
  })
}

test('runtime-driver：restart.max=0 → keepAlive:false；expect/timeoutMs/restart 透传', () => {
  const entry = driverEntry({
    id: 'svc', entry: './x.mjs',
    restart: { max: 0, backoffMs: 100 },
    health: { path: '/healthz', expect: { version: '2.0.0' }, timeoutMs: 5000 },
  })
  assert.equal(entry.serviceSpec.keepAlive, false, 'restart.max=0 必须推导为不自动重启')
  assert.deepEqual(entry.serviceSpec.expect, { version: '2.0.0' })
  assert.equal(entry.serviceSpec.waitMs, 5000)
  assert.deepEqual(entry.serviceSpec.restart, { max: 0, backoffMs: 100 })
  assert.equal(entry.serviceSpec.healthPath, '/healthz')
})

test('runtime-driver：默认（无 restart）keepAlive:true，不误伤', () => {
  const entry = driverEntry({ id: 'svc', entry: './x.mjs', health: { path: '/h' } })
  assert.equal(entry.serviceSpec.keepAlive, true)
  const entry2 = driverEntry({ id: 'svc2', entry: './x.mjs', restart: { max: 3 } })
  assert.equal(entry2.serviceSpec.keepAlive, true, 'restart.max>0 仍 keepAlive')
})

/* ---- scan：块标量 + BOM ---- */

test('scan 块标量 |：聚合多行正文，不再把 "|" 当描述', () => {
  const raw = '---\nname: demo-skill\ndescription: |\n  第一行说明\n  第二行说明\n---\n正文'
  const parsed = parseSkill(raw, 'SKILL.md')
  assert.equal(parsed.description, '第一行说明\n第二行说明')
  assert.equal(parsed.content, '正文')
})

test('scan 块标量 >：折叠为空格', () => {
  const raw = '---\nname: demo-skill\ndescription: >\n  折叠 一行\n  接上\n---\n正文'
  const parsed = parseSkill(raw, 'SKILL.md')
  assert.equal(parsed.description, '折叠 一行 接上')
})

test('scan 剥 BOM：带 BOM 的 frontmatter 不再误报缺失', () => {
  const raw = '﻿---\nname: demo-skill\ndescription: 正常描述\n---\n正文'
  const parsed = parseSkill(raw, 'SKILL.md')
  assert.equal(parsed.name, 'demo-skill')
  assert.equal(parsed.description, '正常描述')
})

test('scan 普通单行描述行为不变', () => {
  const parsed = parseSkill('---\nname: demo-skill\ndescription: "一句话"\n---\n正文', 'SKILL.md')
  assert.equal(parsed.description, '一句话')
})