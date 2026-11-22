/**
 * conductor 端到端验证（docs/suite-interop-standard.md §C/§D 的本地可验证段）：
 *   conductor 发现能力 → 计划 [ppt 导出, 外站发布(高风险)] → 第一步真渲染 pptx 进信封
 *   → 第二步停在确认闸（零执行）→ 用户 approve 签发 Mandate → 发布端按 artifactId 物化字节。
 * 编排器与套件零互依赖：全部经统一描述符发现 + HTTP MCP 调度 + 引用交接。
 * 运行：node scripts/verify/verify-conductor-loop.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve('.')
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href)
const { createToolHost } = await imp('C/packages/capyclaw-tool-host/src/index.mjs')
const { createServiceHost } = await imp('C/packages/capyclaw-service-host/src/index.mjs')
const { createWorkStore } = await imp('C/packages/capyclaw-work-store/src/index.mjs')
const { registerBytesArtifact, materializeArtifact } = await imp('C/packages/capyclaw-work-store/src/interop.mjs')
const { createFileAssetStore } = await imp('C/packages/capyclaw-asset-service/src/index.mjs')
const { renderDeckToPptx } = await imp('A/projects/ppt/src/mcp/tools/domains/pptx-export.mjs')
const { validateCapabilityDescriptor } = await imp('C/packages/capyclaw-suite-kit/src/capability.mjs')
const { readBody, send } = await imp('C/packages/capyclaw-plugin-kit/src/service/http.mjs')
const { createConductorWorkbench } = await imp('A/projects/conductor/workbench/lib/workbench.mjs')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-loop-'))
const toolHost = createToolHost({})
const serviceHost = createServiceHost({})
const store = createWorkStore({ dir: path.join(tmp, 'works') })
const assets = createFileAssetStore({ dir: path.join(tmp, 'assets') })
const apps = []
const listen = async (app, tag) => {
  const l = await app.listen({ port: 0, hostDir: path.join(tmp, tag) })
  apps.push(app)
  return l.url
}
const jfetch = async (base, route, body) => {
  const res = await fetch(base + route, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, data: await res.json() }
}

try {
  /* 1. ppt 提供方：真渲染 pptx → 信封注册，MCP 只回引用（不回字节） */
  const pptApp = serviceHost.createApp({ id: 'verify-ppt', title: 'ppt', version: '0.1.0', contractVersion: '0.1.0' })
  pptApp.post('/mcp', async (req, res) => {
    const body = await readBody(req)
    const deck = {
      title: 'Conductor 闭环演示',
      slides: [{ background: { type: 'solid', color: '#ffffff' }, elements: [{ type: 'text', content: '<p>一句话到上线：编排器闸控闭环</p>', left: 80, top: 200, width: 800, height: 120 }] }],
    }
    const { buffer } = await renderDeckToPptx(deck)
    const work = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 'conductor-loop', title: '编排闭环演示' })
    const env = await registerBytesArtifact(store, assets.put, buffer, {
      type: 'pptx', title: '编排闭环演示.pptx', producer: 'ppt_export_pptx', producerSuite: 'ppt',
      workId: work.id, sessionId: 'conductor-loop',
    })
    send(req, res, 200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, artifactId: env.artifactId, assetRef: env.assetRef, bytes: buffer.length }) }] } })
  })
  const pptUrl = await listen(pptApp, 'ppt')
  toolHost.registerCapabilityDescriptor({
    name: 'ppt.export', capability: 'export', suite: 'ppt', controlMode: 'interface', kind: 'write',
    produces: ['artifact:file/pptx'], risk: 'low', confirm: false, description: '渲染 deck 为 pptx 并注册信封', tool: 'ppt_export_pptx',
  }, { suite: 'ppt', baseUrl: pptUrl })

  /* 2. 发布提供方（高风险）：按 artifactId 物化字节，证明引用交接贯穿编排 */
  const published = []
  const pubApp = serviceHost.createApp({ id: 'verify-publish', title: 'publish', version: '0.1.0', contractVersion: '0.1.0' })
  pubApp.post('/mcp', async (req, res) => {
    const body = await readBody(req)
    const latest = store.listArtifacts({ type: 'pptx', limit: 1 }).items[0]
    assert.ok(latest, '发布端应能按类型找到最新 pptx 信封')
    const { path: filePath } = await materializeArtifact(store, assets.get, latest.artifactId, { dir: path.join(tmp, 'pub'), name: '发布.pptx' })
    published.push({ artifactId: latest.artifactId, bytes: fs.statSync(filePath).size })
    send(req, res, 200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, published: true, artifactId: latest.artifactId, url: 'https://example.com/post/1' }) }] } })
  })
  const pubUrl = await listen(pubApp, 'pub')
  toolHost.registerCapabilityDescriptor({
    name: 'demo.publish', capability: 'publish', suite: 'demo', controlMode: 'browser', kind: 'write',
    consumes: ['artifact:file/pptx'], produces: ['result:url'], auth: 'browser:session', risk: 'high', confirm: true,
    description: '发布到外站（不可逆，需登录+确认）', tool: 'demo_publish',
  }, { suite: 'demo', baseUrl: pubUrl })

  /* 3. conductor：同一 toolHost 里发现两个提供方，编排两步计划 */
  const conductor = createConductorWorkbench({ toolHost, serviceHost, workStore: store })
  const condUrl = await listen(conductor.app, 'cond')
  conductor.publishDescriptors(condUrl, { validate: validateCapabilityDescriptor })

  const found = toolHost.discoverCapabilities({ produces: 'artifact:file/pptx' })
  assert.equal(found[0].descriptor.name, 'ppt.export')
  const created = await jfetch(condUrl, '/api/plans', {
    title: '做 PPT 并发布', sessionId: 'conductor-loop',
    steps: [
      { produces: 'artifact:file/pptx', args: {}, preview: '渲染演示 PPT' },
      { name: 'demo.publish', args: {}, preview: '发布到 example.com（不可逆）' },
    ],
  })
  const planId = created.data.plan.planId

  /* 4. 执行：第一步真产出；第二步先卡登录闸，登录后卡确认闸，全程零悄悄执行 */
  const run1 = await jfetch(condUrl, '/api/plans/run', { planId })
  assert.equal(run1.data.results[0].decision, 'proceed')
  assert.equal(run1.data.results[1].decision, 'login')
  assert.equal(published.length, 0)
  const run2 = await jfetch(condUrl, '/api/plans/run', { planId, authenticated: true })
  // 第一步已 done 被跳过（不进 results），本轮只有第二步
  assert.equal(run2.data.results[0].decision, 'confirm')
  assert.equal(published.length, 0)

  /* 5. 用户点头 → Mandate → 发布端物化真实 pptx 字节 */
  const stepId = run2.data.plan.steps[1].stepId
  const approved = await jfetch(condUrl, '/api/plans/gate', { planId, stepId, action: 'approve', grantedBy: 'user', authenticated: true })
  assert.equal(approved.data.decision, 'proceed')
  assert.ok(approved.data.mandate.mandateId.startsWith('mdt_'))
  assert.equal(published.length, 1)

  const final = await jfetch(condUrl, `/api/plan?planId=${planId}`)
  assert.equal(final.data.plan.status, 'done')
  const artifactId = final.data.plan.steps[0].result.artifactId
  assert.equal(published[0].artifactId, artifactId, '发布端拿到的正是编排第一步产出的信封')
  assert.ok(published[0].bytes > 1000)
  assert.ok(store.listWorks({ suite: 'conductor' }).items.some((w) => w.id === planId), '计划已作品化')

  console.log(`CONDUCTOR-LOOP PASS: 发现→计划→pptx(${published[0].bytes}B, ${artifactId})→登录闸→确认闸→Mandate→发布，全程引用交接+闸控`)
} finally {
  for (const app of apps) { try { await app.close() } catch { /* 忽略 */ } }
  store.close()
  fs.rmSync(tmp, { recursive: true, force: true })
}
