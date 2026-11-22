/**
 * works-suite 呈现面 + 共享媒体仓集成测试（对着真实公共基建，非 mock 实现）：
 *   §A.5/§C.7 attachSurface 挂到真 service-host app 后，/api/surface 自描述 +
 *             /embed.js 握手客户端确实可被 dispatch 命中（先于业务大路由短路）。
 *   媒体仓   resolveMediaStore 经真 createAssetHost：有共享 store 用共享池，
 *             无 store 走共享 createFileStore 工厂，内容寻址往返一致。
 * 跑法：node --test --test-isolation=none test/surface.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServiceApp } from '@capyclaw/service-host/src'
import { createAssetHost } from '@capyclaw/asset-service/src'
import { createToolHost } from '@capyclaw/tool-host/src'
import { attachSurface } from '@capyclaw/suite-kit/surface'
import { validateCapabilityDescriptor } from '@capyclaw/suite-kit/capability'
import { resolveMediaStore } from '../lib/media.mjs'
import {
  attachPrefixTolerantSurface,
  worksSurfaceDescriptor,
  registerWorksSurface,
  unregisterWorksSurface,
  WORKS_SURFACE_DESCRIPTOR_NAME,
} from '../lib/surface.mjs'

const SUITE = 'capyclaw-works-suite'
const EMBED_PATH = '/plugins/foundation-shared/offline-ddr0'

function tmp(t, prefix = 'ddr0-surface-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  return dir
}

/** 最小可记录 res：dispatch 只用到 writeHead/end/setHeader/getHeader/headersSent。 */
function mockRes() {
  return {
    statusCode: 0,
    headers: {},
    headersSent: false,
    chunks: [],
    writeHead(status, headers) {
      this.statusCode = status
      Object.assign(this.headers, headers || {})
      this.headersSent = true
    },
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v },
    getHeader(k) { return this.headers[String(k).toLowerCase()] },
    end(body) { if (body != null) this.chunks.push(Buffer.from(body)) },
    destroy() {},
    get body() { return Buffer.concat(this.chunks).toString('utf8') },
  }
}

function get(app, pathname) {
  const res = mockRes()
  return app.dispatch({ method: 'GET', url: pathname, headers: {} }, res).then(() => res)
}

/* ---------------- 呈现面握手（真 service-host app） ---------------- */

test('attachSurface：/api/surface 自描述 works-suite（standalone+embeddable）', async () => {
  const app = createServiceApp({ id: 'offline-ddr0' })
  // 业务大路由后注册：surface 必须先短路，否则 /api/surface 会掉进镜像/反代。
  attachSurface(app, { suite: SUITE, embedPath: EMBED_PATH })
  app.use(() => { throw new Error('surface 未短路，掉进了业务路由') })

  const res = await get(app, '/api/surface')
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.suite, SUITE)
  assert.equal(body.standalone, true)
  assert.equal(body.embeddable, true)
  assert.equal(body.embedPath, EMBED_PATH)
  assert.ok(body.protocolVersion, '带嵌入协议版本')
})

test('attachSurface：/embed.js 直出握手客户端真源（javascript）', async () => {
  const app = createServiceApp({ id: 'offline-ddr0' })
  attachSurface(app, { suite: SUITE, embedPath: EMBED_PATH })
  const res = await get(app, '/embed.js')
  assert.equal(res.statusCode, 200)
  assert.match(res.headers['content-type'], /application\/javascript/)
  assert.ok(res.body.length > 0, 'embed.js 非空')
})

/* ---------------- 共享媒体仓（真 createAssetHost） ---------------- */

test('resolveMediaStore：共享 host 有 store → 直接用共享池（同一身份）', async (t) => {
  const assets = createAssetHost({ dir: tmp(t) })
  assert.ok(assets.store, '配置 dir 后 host.store 在场')
  const ms = resolveMediaStore({ assets, dir: tmp(t, 'ddr0-private-'), log: null })
  assert.equal(ms, assets.store, '优先复用共享 store，不自开私有仓')
  const { id } = await ms.put(Buffer.from('共享池字节'), 'text/plain')
  const got = await ms.get(id)
  assert.equal(got.data.toString('utf8'), '共享池字节')
})

test('resolveMediaStore：共享 host 无 store → 走共享 createFileStore 工厂（往返一致）', async (t) => {
  const assets = createAssetHost({}) // core 默认无 dir/storeClient → store=null
  assert.equal(assets.store, null)
  assert.equal(typeof assets.createFileStore, 'function')
  const dir = tmp(t, 'ddr0-factory-')
  const ms = resolveMediaStore({ assets, dir, log: null })
  assert.notEqual(ms, assets.store)
  const { id, size } = await ms.put(Buffer.from('工厂仓字节'), 'text/plain')
  assert.ok(id && size > 0)
  assert.equal(await ms.has(id), true)
  const got = await ms.get(id)
  assert.equal(got.data.toString('utf8'), '工厂仓字节')
})

test('resolveMediaStore：无 assets 服务（离线独立）→ 私有仓兜底可用', async (t) => {
  const ms = resolveMediaStore({ assets: null, dir: tmp(t, 'ddr0-standalone-'), log: null })
  const { id } = await ms.put(Buffer.from('离线字节'), 'text/plain')
  const got = await ms.get(id)
  assert.equal(got.data.toString('utf8'), '离线字节')
})

/* ---------------- 前缀容忍呈现面（共享宿主不剥 mount 的真实形态） ---------------- */

// 模拟 plugin.mjs 的 splitMount：共享宿主只剥 foundation 公共前缀，u.pathname 仍带 mount。
const MOUNT = '/offline-ddr0'
function restOf(req, u) {
  const p = u.pathname
  if (p === MOUNT) return '/'
  const at = p.indexOf(MOUNT + '/')
  if (at >= 0) return p.slice(at + MOUNT.length) || '/'
  return p
}

test('attachPrefixTolerantSurface：mount 未剥（共享宿主）/api/surface 仍按 rest 命中', async () => {
  const app = createServiceApp({ id: 'offline-ddr0' })
  attachPrefixTolerantSurface(app, { suite: SUITE, embedPath: EMBED_PATH, restOf })
  app.use(() => { throw new Error('surface 未短路，掉进了业务路由') })
  // 共享宿主真实形态：pathname 保留 '/offline-ddr0' 前缀。
  const res = await get(app, '/offline-ddr0/api/surface')
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.suite, SUITE)
  assert.equal(body.embeddable, true)
  assert.equal(body.embedPath, EMBED_PATH)
})

test('attachPrefixTolerantSurface：mount 已剥 + /embed.js 未剥 两种形态都命中', async () => {
  const app = createServiceApp({ id: 'offline-ddr0' })
  attachPrefixTolerantSurface(app, { suite: SUITE, embedPath: EMBED_PATH, restOf })
  const stripped = await get(app, '/api/surface') // 已剥干净
  assert.equal(stripped.statusCode, 200)
  assert.equal(JSON.parse(stripped.body).suite, SUITE)
  const embed = await get(app, '/offline-ddr0/embed.js') // 未剥
  assert.equal(embed.statusCode, 200)
  assert.match(embed.headers['content-type'], /application\/javascript/)
})

/* ---------------- 上墙描述符（只带 surface、无 tool；真 tool-host 投影） ---------------- */

test('worksSurfaceDescriptor：校验合法 + 无 tool 字段（零 agent 工具接口）', () => {
  const d = worksSurfaceDescriptor({ embedPath: EMBED_PATH })
  const verdict = validateCapabilityDescriptor(d)
  assert.equal(verdict.ok, true, (verdict.errors || []).join('; '))
  assert.equal(d.tool, undefined, '不得带可调用 tool')
  assert.equal(d.surface.embeddable, true)
  assert.equal(d.surface.embedPath, EMBED_PATH)
})

test('registerWorksSurface：真 tool-host listSurfaces 投影出 works 工作台行；卸载即下墙', () => {
  const host = createToolHost({ validateDescriptor: validateCapabilityDescriptor })
  assert.equal(host.listSurfaces().length, 0)
  assert.equal(registerWorksSurface(host, { embedPath: EMBED_PATH }), true)

  const rows = host.listSurfaces()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, 'works-workbench')
  assert.equal(rows[0].suite, 'works')
  assert.equal(rows[0].path, EMBED_PATH + '/')
  assert.equal(rows[0].title, 'Works 作品墙')

  // 目录里确有该描述符，且不带 tool。
  const entry = host.capabilityCatalog().find((e) => e.descriptor.name === WORKS_SURFACE_DESCRIPTOR_NAME)
  assert.ok(entry)
  assert.equal(entry.descriptor.tool, undefined)

  // 幂等覆盖：再注册不产生重复行。
  registerWorksSurface(host, { embedPath: EMBED_PATH })
  assert.equal(host.listSurfaces().length, 1)

  // 卸载即下墙。
  unregisterWorksSurface(host)
  assert.equal(host.listSurfaces().length, 0)
})

test('registerWorksSurface：toolHost 不在场 → 静默降级返回 false（离线独立不报错）', () => {
  assert.equal(registerWorksSurface(null, { embedPath: EMBED_PATH }), false)
  assert.equal(registerWorksSurface({}, { embedPath: EMBED_PATH }), false)
  assert.equal(unregisterWorksSurface(null), false)
})
