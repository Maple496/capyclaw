/**
 * 媒体物化验收（lib/media.mjs + sync 媒体分支 + wire 媒体透传 + 本地直出路由）。
 *
 * 背景：mirror 无媒体文件，视频/音频作品引用源站 /api/works/media/file/<sha>.mp4，
 * 离线打不开；外部 http 图床/视频链接源站删图即挂。物化=下载进本地内容寻址资产仓 +
 * 引用改写成本地直出路径（不取消引用、不内联）。
 *
 * 覆盖：
 *  - scanMediaUrls / itemMediaUrls / localMediaSha 扫描与识别；
 *  - materializeMedia：下载落仓 + 改写映射 + 幂等（已本地不重下）+ 失败降级；
 *  - rewriteMedia / rewriteItemMedia 文本与结构化字段改写；
 *  - createMediaHandler：三种路径形状直出 + Range 分片（206/suffix/416）+ 未命中交回；
 *  - sync 媒体作品（has_code:false）：不要求代码、物化落盘、wire 透传 media/launch 可播；
 *  - sync 代码内嵌外部媒体 URL：物化改写 + mirror 刷新；
 *  - sync 媒体 healed：版本门控跳过的媒体作品二次 run 补物化（零代码请求）；
 *  - sync 媒体下载失败：保留原 URL + mediaFailed，不阻塞作品落盘。
 *
 * 跑法：node --test --test-isolation=none test/*.test.mjs（包内 npm test）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createWorkStore } from '@capyclaw/work-store/src'
import { createSync } from '../lib/sync.mjs'
import { createRemoteClient } from '../lib/remote.mjs'
import { createWorkStoreSource } from '../lib/workstore.mjs'
import {
  createMediaStore, createMediaHandler, scanMediaUrls, itemMediaUrls,
  localMediaSha, materializeMedia, rewriteMedia, rewriteItemMedia,
} from '../lib/media.mjs'

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

function tmpDir(t, prefix = 'ddr0-media-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  return dir
}
function newWS(t) {
  const ws = createWorkStore({ env: { DSH_HOME: tmpDir(t) } })
  t.after(() => { try { ws.close() } catch { /* ignore */ } })
  return ws
}
function newMirror(t) {
  const dir = tmpDir(t, 'ddr0-media-mirror-')
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), '[]')
  return dir
}

/** 一段假媒体字节 + 其 sha。 */
function mediaBytes(tag = 'video') {
  const buf = Buffer.from(`fake-${tag}-bytes-${Math.random().toString(16).slice(2)}`)
  return { buf, sha: sha256(buf) }
}

/** mock 上游：列表 + 代码 + 媒体路径（源站相对 + 绝对外部 URL 都走注入 request）。 */
function mockRemote(state) {
  const calls = []
  async function request(p) {
    calls.push(p)
    const listM = /^\/api\/community\/category\/([a-z_]+)\?/.exec(p)
    if (listM) {
      const items = (state.items || []).filter((it) => (it._cat || 'ppt') === listM[1])
      return json({ status: 'ok', items, total: items.length, limit: 100, offset: 0, has_more: false })
    }
    // 媒体（源站相对路径 / 绝对外部 URL）：state.media[url] = {buf, contentType} 或 'fail'。
    if (state.media && Object.prototype.hasOwnProperty.call(state.media, p)) {
      const m = state.media[p]
      if (m === 'fail') return { status: 500, headers: {}, body: Buffer.alloc(0) }
      return { status: 200, headers: { 'content-type': m.contentType || 'application/octet-stream' }, body: m.buf }
    }
    const codeM = /^\/api\/works\/works\/(\d+)\/version\/(\d+)\/js$/.exec(p)
    if (codeM) {
      const code = (state.code && state.code[codeM[1]]) || `// code ${codeM[1]}`
      return { status: 200, headers: { 'content-type': 'application/javascript' }, body: Buffer.from(code, 'utf8') }
    }
    if (/\/description-md$/.test(p)) return json({ view_source: '', description_md: '' })
    const detM = /^\/api\/works\/(\d+)$/.exec(p)
    if (detM) return json({ status: 'ok', item: (state.items || []).find((x) => x.id === Number(detM[1])) || null })
    return { status: 404, headers: {}, body: Buffer.alloc(0) }
  }
  function json(obj) {
    return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(obj), 'utf8') }
  }
  return { client: createRemoteClient({ request, originHost: 'ddr0.test' }), calls }
}

/** 媒体作品 item（has_code:false + media/launch/attachments，仿 2528 大雄兔）。 */
function mediaItem(id, { sha, ext = '.mp4', name = `媒体${id}`, cat = 'game' } = {}) {
  const url = `/api/works/media/file/${sha}${ext}`
  return {
    id, ref: `WORKS-${id}`, name, tags: '视频', emoji: '🎬', author: '站长',
    description: `媒体作品${id}`, brief: '', status: 3,
    latest_version: 1, default_version: 1, has_code: false,
    media: { url, content_type: ext === '.wav' ? 'audio/wav' : 'video/mp4' },
    launch: { type: 'inline', media: { url } },
    view: { kind: 'code', source: `${sha}${ext}` },
    attachments: [{ url: `/api/works-files/${sha}${ext}`, name: `${sha}${ext}` }],
    item_type: 'works', _cat: cat,
  }
}

/* ---------------- 纯函数：扫描 / 识别 / 改写 ---------------- */

test('scanMediaUrls：绝对 http 媒体 URL + 源站相对路径都扫到，去重', () => {
  const { sha } = mediaBytes()
  const text = `img("https://cdn.example.com/a.png?v=2"); v("/api/works/media/file/${sha}.mp4"); `
    + `dup("https://cdn.example.com/a.png?v=2"); notMedia("https://x.com/page.html");`
  const urls = scanMediaUrls(text)
  assert.ok(urls.includes('https://cdn.example.com/a.png?v=2'))
  assert.ok(urls.includes(`/api/works/media/file/${sha}.mp4`))
  assert.equal(urls.filter((u) => u === 'https://cdn.example.com/a.png?v=2').length, 1, '去重')
  assert.ok(!urls.some((u) => u.endsWith('.html')), '非媒体扩展名不扫')
})

test('itemMediaUrls：media/launch.media/attachments/view.source 全收集', () => {
  const { sha } = mediaBytes()
  const it = mediaItem(2528, { sha })
  const urls = itemMediaUrls(it)
  assert.ok(urls.includes(`/api/works/media/file/${sha}.mp4`))
  assert.ok(urls.includes(`/api/works-files/${sha}.mp4`))
  assert.deepEqual(itemMediaUrls(null), [])
  assert.deepEqual(itemMediaUrls({}), [])
})

test('localMediaSha：三种本地形状 + 源站相对路径都识别 sha', () => {
  const { sha } = mediaBytes()
  assert.equal(localMediaSha(`/api/works/media/file/${sha}.mp4`), sha)
  assert.equal(localMediaSha(`/api/works-files/${sha}.wav`), sha)
  assert.equal(localMediaSha(`/assets/${sha}`), sha)
  assert.equal(localMediaSha('https://cdn.example.com/a.png'), null)
})

test('rewriteMedia / rewriteItemMedia：文本与结构化字段改写成局部路径', () => {
  const { sha } = mediaBytes()
  const ext = 'https://cdn.example.com/a.png'
  const local = `/api/works/media/file/${sha}.png`
  const map = { [ext]: local }
  assert.equal(rewriteMedia(`x("${ext}")`, map), `x("${local}")`)
  const it = { media: { url: ext }, launch: { type: 'inline', media: { url: ext } }, attachments: [{ url: ext }] }
  const out = rewriteItemMedia(it, map)
  assert.equal(out.media.url, local)
  assert.equal(out.launch.media.url, local)
  assert.equal(out.attachments[0].url, local)
  assert.equal(it.media.url, ext, '不改原 item')
})

/* ---------------- materializeMedia：下载落仓 + 幂等 + 降级 ---------------- */

test('materializeMedia：下载落仓 + 映射；本地形状二次幂等不重下；失败保留原 URL', async (t) => {
  const store = createMediaStore({ dir: tmpDir(t) })
  const { buf, sha } = mediaBytes()
  const { buf: buf2, sha: sha2 } = mediaBytes()
  const ext = 'https://cdn.example.com/a.png'
  const origin = `/api/works/media/file/${sha2}.mp4`
  const state = { media: { [ext]: { buf, contentType: 'image/png' }, [origin]: { buf: buf2, contentType: 'video/mp4' } } }
  const { client, calls } = mockRemote(state)
  const r1 = await materializeMedia({ urls: [ext, origin], remote: client, store })
  assert.equal(r1.fetched.length, 2)
  assert.equal(r1.failed.length, 0)
  assert.equal(r1.map[ext], `/api/works/media/file/${sha}.png`)
  assert.equal(r1.map[origin], `/api/works/media/file/${sha2}.mp4`)
  assert.ok(store.has(sha))
  assert.ok(store.has(sha2))
  // 本地形状（URL 里含 sha）二次幂等：已落仓 → 零下载请求。
  calls.length = 0
  const r2 = await materializeMedia({ urls: [origin], remote: client, store })
  assert.equal(r2.fetched.length, 0, '本地形状已落仓不重下')
  assert.equal(calls.length, 0)
  assert.equal(r2.map[origin], `/api/works/media/file/${sha2}.mp4`)
  // 失败降级：原 URL 不进映射。
  const bad = 'https://cdn.example.com/gone.png'
  state.media[bad] = 'fail'
  const r3 = await materializeMedia({ urls: [bad], remote: client, store })
  assert.equal(r3.failed.length, 1)
  assert.equal(r3.map[bad], undefined)
})

/* ---------------- createMediaHandler：直出 + Range ---------------- */

function fakeRes() {
  const r = { statusCode: 0, headers: {}, body: null, ended: false }
  r.writeHead = (code, headers) => { r.statusCode = code; r.headers = headers || {} }
  r.end = (b) => { r.body = b; r.ended = true }
  return r
}

test('createMediaHandler：三种路径直出 + Range 206/suffix/416 + 未命中交回', async (t) => {
  const store = createMediaStore({ dir: tmpDir(t) })
  const { buf, sha } = mediaBytes()
  await store.put(buf, 'video/mp4')
  const handler = createMediaHandler({ store })
  // 全量 200。
  for (const p of [`/api/works/media/file/${sha}.mp4`, `/api/works-files/${sha}.mp4`, `/assets/${sha}`]) {
    const res = fakeRes()
    assert.equal(handler({ method: 'GET', headers: {} }, res, p), true)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body, buf)
    assert.equal(res.headers['accept-ranges'], 'bytes')
  }
  // Range 中段 → 206。
  const res206 = fakeRes()
  handler({ method: 'GET', headers: { range: 'bytes=2-5' } }, res206, `/api/works/media/file/${sha}.mp4`)
  assert.equal(res206.statusCode, 206)
  assert.deepEqual(res206.body, buf.subarray(2, 6))
  assert.equal(res206.headers['content-range'], `bytes 2-5/${buf.length}`)
  // suffix bytes=-4 → 末 4 字节。
  const resSuf = fakeRes()
  handler({ method: 'GET', headers: { range: 'bytes=-4' } }, resSuf, `/assets/${sha}`)
  assert.equal(resSuf.statusCode, 206)
  assert.deepEqual(resSuf.body, buf.subarray(buf.length - 4))
  // 越界 → 416。
  const res416 = fakeRes()
  handler({ method: 'GET', headers: { range: `bytes=${buf.length + 10}-` } }, res416, `/assets/${sha}`)
  assert.equal(res416.statusCode, 416)
  // 未命中（仓里无此 sha / 非媒体路径）→ false 交回 mirror。
  assert.equal(handler({ method: 'GET', headers: {} }, fakeRes(), `/assets/${'f'.repeat(64)}`), false)
  assert.equal(handler({ method: 'GET', headers: {} }, fakeRes(), '/api/works/123'), false)
  assert.equal(handler({ method: 'POST', headers: {} }, fakeRes(), `/assets/${sha}`), false)
})

/* ---------------- sync 媒体作品 + 代码内嵌 + healed + 降级 ---------------- */

test('sync 媒体作品：has_code:false 不要求代码，物化落盘 + wire 透传可播', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const mediaDir = tmpDir(t)
  const mediaStore = createMediaStore({ dir: mediaDir })
  const { buf, sha } = mediaBytes('video')
  const it = mediaItem(2528, { sha })
  const state = { items: [it], media: { [it.media.url]: { buf, contentType: 'video/mp4' } } }
  const { client } = mockRemote(state)
  const wsSource = createWorkStoreSource({ dir: tmpDir(t), mirrorDir, store: ws })
  const sync = createSync({ store: ws, remote: client, mirrorDir, wsSource, mediaStore })
  const report = await sync.run({})
  assert.equal(report.ok, true)
  assert.equal(report.failed, 0, '媒体作品不因无代码标 failed')
  assert.equal(report.seeded, 1)
  assert.equal(report.mediaFetched, 1)
  assert.ok(mediaStore.has(sha), '媒体字节落本地仓')
  // work-store：meta.ddr0 存物化后的 media/launch（本地路径）。
  const work = ws.getWork('ddr0:game:ddr0-2528')
  assert.ok(work)
  assert.equal(work.meta.ddr0.media.url, `/api/works/media/file/${sha}.mp4`)
  // wire 透传：has_code:false + media + launch.inline，前端可播。
  const wire = wsSource.listItems().find((x) => x.ddr0_id === 2528)
  assert.ok(wire)
  assert.equal(wire.has_code, false)
  assert.equal(wire.code_url, '')
  assert.equal(wire.media.url, `/api/works/media/file/${sha}.mp4`)
  assert.equal(wire.launch.type, 'inline')
})

test('sync 代码内嵌外部媒体 URL：物化改写代码 + mirror 刷新', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const mediaStore = createMediaStore({ dir: tmpDir(t) })
  const { buf, sha } = mediaBytes('img')
  const ext = 'https://cdn.example.com/pic.png'
  const code = `const img = "${ext}"; // 图`
  const it = { id: 3687, ref: 'WORKS-3687', name: '带图作品', tags: '示例', emoji: '📑', author: '站长', description: '', brief: '', status: 3, latest_version: 1, default_version: 1, view: { kind: 'code' }, item_type: 'works' }
  const state = { items: [it], code: { 3687: code }, media: { [ext]: { buf, contentType: 'image/png' } } }
  const { client } = mockRemote(state)
  const sync = createSync({ store: ws, remote: client, mirrorDir, mediaStore })
  const report = await sync.run({})
  assert.equal(report.mediaFetched, 1)
  const work = ws.getWork('ddr0:ppt:ddr0-3687')
  const stored = ws.readState(work.id).code
  assert.ok(stored.includes(`/api/works/media/file/${sha}.png`), '代码内 URL 改写成本地路径')
  assert.ok(!stored.includes(ext), '外部 URL 已消除')
  // mirror 代码快照也是改写后的。
  const manifest = JSON.parse(fs.readFileSync(path.join(mirrorDir, 'manifest.json'), 'utf8'))
  const codeEntry = manifest.find((e) => e.path === '/api/works/works/3687/version/1/js')
  const mirrorCode = fs.readFileSync(path.join(mirrorDir, 'files', codeEntry.file), 'utf8')
  assert.ok(mirrorCode.includes(`/api/works/media/file/${sha}.png`))
})

test('sync 媒体 healed：版本门控跳过的媒体作品二次 run 补物化（零代码请求）', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const mediaStore = createMediaStore({ dir: tmpDir(t) })
  const { buf, sha } = mediaBytes('video')
  const it = mediaItem(2528, { sha })
  const state = { items: [it], media: { [it.media.url]: { buf, contentType: 'video/mp4' } } }
  const { client, calls } = mockRemote(state)
  // 第一次：无 mediaStore（模拟旧版同步只落了台账，没物化媒体）。
  const syncNoMedia = createSync({ store: ws, remote: client, mirrorDir })
  await syncNoMedia.run({})
  assert.ok(ws.getWork('ddr0:game:ddr0-2528'), '媒体作品已落台账')
  assert.ok(!mediaStore.has(sha), '尚未物化')
  // 第二次：带 mediaStore，版本未变 → 门控跳过，但媒体 healed 补物化。
  calls.length = 0
  const sync = createSync({ store: ws, remote: client, mirrorDir, mediaStore })
  const report = await sync.run({})
  assert.equal(report.skipped, 1, '版本门控跳过')
  assert.equal(report.mediaFetched, 1, 'healed 补物化')
  assert.ok(mediaStore.has(sha))
  assert.ok(calls.every((p) => p.startsWith('/api/community/category/') || p === it.media.url), `零代码请求：${calls.join(', ')}`)
  assert.ok(report.details.some((d) => d.status === 'media-healed'))
})

test('sync 媒体下载失败：保留原 URL + mediaFailed，不阻塞作品落盘', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const mediaStore = createMediaStore({ dir: tmpDir(t) })
  const { sha } = mediaBytes('video')
  const it = mediaItem(2528, { sha })
  const state = { items: [it], media: { [it.media.url]: 'fail', [`/api/works-files/${sha}.mp4`]: 'fail' } }
  const { client } = mockRemote(state)
  const sync = createSync({ store: ws, remote: client, mirrorDir, mediaStore })
  const report = await sync.run({})
  assert.equal(report.ok, true)
  assert.equal(report.failed, 0, '媒体失败不阻塞作品')
  assert.equal(report.mediaFailed, 2, 'media/file 与 works-files 两个形状都失败')
  assert.equal(report.seeded, 1, '作品照常落盘')
  const work = ws.getWork('ddr0:game:ddr0-2528')
  assert.equal(work.meta.ddr0.media.url, it.media.url, '失败保留原 URL（降级）')
  assert.ok(!mediaStore.has(sha))
})