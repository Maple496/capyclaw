import test from 'node:test'
import assert from 'node:assert/strict'
import { auditDeck } from '../src/core/audit.js'
import { imageMime, imageSize } from '../src/mcp/tools/domains/image.mjs'
import { isStockPreview } from '../src/mcp/tools/domains/remote-image.mjs'
import { filterCandidates, parseBingImages } from '../src/mcp/tools/capabilities/imagesearch.mjs'

/* ---------- 一、图搜：候选必须按「真实尺寸」而不是 Bing 声明筛 ---------- */

test('parseBingImages：解实体、跳重复、按 limit 截断，宽高不再当依据', () => {
  const html = [
    '<a m="{&quot;murl&quot;:&quot;https://a.test/x.jpg&quot;,&quot;purl&quot;:&quot;https://p.test/1&quot;,&quot;t&quot;:&quot; 甲  图 &quot;,&quot;w&quot;:4000}">',
    '<a m="{&quot;murl&quot;:&quot;https://a.test/x.jpg&quot;,&quot;t&quot;:&quot;重复&quot;}">',
    '<a m="{&quot;murl&quot;:&quot;https://b.test/y.jpg&quot;,&quot;t&quot;:&quot;乙&quot;}">',
    '<a m="not-json">',
  ].join('')
  const items = parseBingImages(html, 10)
  assert.equal(items.length, 2)
  assert.equal(items[0].url, 'https://a.test/x.jpg')
  assert.equal(items[0].title, '甲 图')
  assert.equal(items[0].page, 'https://p.test/1')
  assert.equal(items[1].url, 'https://b.test/y.jpg')
  /* Bing 的宽高经常是 0/缺失，干脆不带出来，免得下游当依据 */
  assert.equal('width' in items[0], false)
})

test('图库预览站被识别（域名 / 水印路径 / 缩略图文件名）', () => {
  assert.equal(isStockPreview('https://www.nipic.com/show/1/2/abc.jpg'), true)
  assert.equal(isStockPreview('https://cdn.699pic.com/images/abc.jpg'), true)
  assert.equal(isStockPreview('https://c8.alamy.com/comp/ABC/x.jpg'), true)
  assert.equal(isStockPreview('https://example.com/photo_watermark.jpg'), true)
  assert.equal(isStockPreview('https://example.com/img_thumb_400.jpg'), true)
  assert.equal(isStockPreview('https://example.com/img_preview.jpg'), true)
  /* 正常的政府/媒体配图不能被误杀 */
  assert.equal(isStockPreview('https://www.sz.gov.cn/img/2024/skyline.jpg'), false)
  assert.equal(isStockPreview('https://upload.wikimedia.org/wikipedia/commons/a/ab/Shenzhen.jpg'), false)
  assert.equal(isStockPreview('http://www.sz.gov.cn/attachment/1/2/3/456789.jpg'), false)
  /* 2026-11-12 线上漏网的两类：freepik 带水印的公开 CDN 图、vecteezy 的缩略图路径与视频截帧 */
  assert.equal(isStockPreview('https://img.freepik.com/premium-photo/office-meeting_220770-19541.jpg?w=1380'), true)
  assert.equal(isStockPreview('https://img.freepik.com/free-photo/team-meeting.jpg'), true)
  assert.equal(
    isStockPreview('https://static.vecteezy.com/system/resources/thumbnails/080/337/874/large/dashboard-video.jpg'),
    true,
  )
  assert.equal(
    isStockPreview('https://static.vecteezy.com/system/resources/thumbnails/080/337/874/large/dashboard.jpg'),
    true,
  )
  /* vecteezy 的免费预览（previews/…/free-photo.jpg）实测无水印，不能被一刀切掉 */
  assert.equal(
    isStockPreview('https://static.vecteezy.com/system/resources/previews/029/564/237/non_2x/team-meeting-free-photo.jpg'),
    false,
  )
  /* 2026-11-12 第二次漏网：vecteezy 的 large_2x / non_2x 预览整张铺水印格子，实测 4 张插进 deck 全带水印 */
  assert.equal(
    isStockPreview('https://static.vecteezy.com/system/resources/previews/072/545/588/non_2x/team-brainstorming-ideas-photo.jpeg'),
    true,
  )
  assert.equal(
    isStockPreview('https://static.vecteezy.com/system/resources/previews/032/168/361/large_2x/corporate-office-discussion-photo.jpg'),
    true,
  )
  /* CSDN 图床带 ?x-oss-process=image/watermark,… 的会打角标；不带参数的可以正常用 */
  assert.equal(
    isStockPreview('https://img-blog.csdnimg.cn/20201218222752892.png?x-oss-process=image/watermark,type_ZmFuZ3poZW5naGVpdGk,size_16'),
    true,
  )
  assert.equal(isStockPreview('https://img-blog.csdnimg.cn/20201218222752892.png'), false)
  /* 名字里带 video 的真实照片不算视频截帧 */
  assert.equal(isStockPreview('https://example.com/video-wall-setup.jpg'), false)
})

test('filterCandidates：真实尺寸不够、图库预览、死链都被剔掉', async () => {
  const items = [
    { url: 'https://x.test/ok-big.jpg' },
    { url: 'https://x.test/ok-small.jpg' },
    { url: 'https://x.test/ok-unknown.jpg' },
    { url: 'https://www.nipic.com/show/1.jpg' },
    { url: 'https://x.test/dead.jpg' },
  ]
  const results = {
    'https://x.test/ok-big.jpg': { ok: true, width: 1600, height: 900, bytes: 240000, type: 'image/jpeg' },
    'https://x.test/ok-small.jpg': { ok: true, width: 300, height: 200, bytes: 12000, type: 'image/jpeg' },
    'https://x.test/ok-unknown.jpg': { ok: true, width: 0, height: 0, bytes: 9000, type: 'image/jpeg' },
    'https://x.test/dead.jpg': { ok: false, code: 'HTTP_404', reason: '链接已失效', permanent: true },
  }
  const probe = async (url) => results[url]
    || { ok: false, code: 'STOCK_PREVIEW', reason: '图库预览站', permanent: true }

  const out = await filterCandidates(items, 5, 1200, Date.now() + 5000, { probe })
  assert.deepEqual(out.verified.map((i) => i.url), ['https://x.test/ok-big.jpg'])
  assert.equal(out.verified[0].width, 1600)
  assert.equal(out.verified[0].bytes, 240000)
  /* 宽高解不出的进 unverified（未显式指定尺寸时的兜底），并标成 null */
  assert.deepEqual(out.unverified.map((i) => i.url), ['https://x.test/ok-unknown.jpg'])
  assert.equal(out.unverified[0].width, null)
  assert.deepEqual(out.rejected.map((i) => i.code).sort(), ['HTTP_404', 'TOO_SMALL'])
  assert.equal(out.stock.length, 1)
  /* 候选顺序：verified 在前，unverified 垫底 */
  assert.deepEqual(out.candidates.map((i) => i.url), ['https://x.test/ok-big.jpg', 'https://x.test/ok-unknown.jpg'])
})

test('filterCandidates：显式 min_width 时尺寸未知的一律不返回', async () => {
  const items = [{ url: 'https://x.test/u.jpg' }, { url: 'https://x.test/big.jpg' }]
  const results = {
    'https://x.test/u.jpg': { ok: true, width: 0, height: 0, bytes: 5000, type: 'image/jpeg' },
    'https://x.test/big.jpg': { ok: true, width: 2000, height: 1125, bytes: 400000, type: 'image/jpeg' },
  }
  const out = await filterCandidates(items, 4, 1200, Date.now() + 5000, {
    strict: true, probe: async (url) => results[url],
  })
  assert.deepEqual(out.candidates.map((i) => i.url), ['https://x.test/big.jpg'])
  assert.ok(out.rejected.some((i) => i.code === 'UNKNOWN_SIZE'))
  assert.equal(out.unverified.length, 0)
})

test('filterCandidates：探测抛错按「暂时不可用」处理，不炸整轮', async () => {
  const out = await filterCandidates([{ url: 'https://x.test/a.jpg' }], 2, 480, Date.now() + 5000, {
    probe: async () => { throw new Error('boom') },
  })
  assert.equal(out.verified.length, 0)
  assert.equal(out.unverified.length, 1)
  assert.equal(out.rejected.length, 0)
})

/* ---------- 二、尺寸解析：预检读头字节要靠它 ---------- */

test('imageSize：PNG / JPEG / GIF / WebP / AVIF 都能解出画布尺寸', () => {
  const png = Buffer.alloc(30)
  png.writeUInt8(0x89, 0); png.writeUInt8(0x50, 1)
  png.write('NG', 2, 'ascii')
  png.writeUInt32BE(1600, 16); png.writeUInt32BE(900, 20)
  assert.deepEqual(imageSize(png), [1600, 900])

  /* VP8X：画布尺寸是 24 起的三字节（值 +1） */
  const vp8x = Buffer.alloc(32)
  vp8x.write('RIFF', 0, 'ascii'); vp8x.write('WEBP', 8, 'ascii'); vp8x.write('VP8X', 12, 'ascii')
  vp8x.writeUIntLE(1599, 24, 3); vp8x.writeUIntLE(899, 27, 3)
  assert.deepEqual(imageSize(vp8x), [1600, 900])

  /* VP8L：21 起的 14+14 位无损画布 */
  const vp8l = Buffer.alloc(30)
  vp8l.write('RIFF', 0, 'ascii'); vp8l.write('WEBP', 8, 'ascii'); vp8l.write('VP8L', 12, 'ascii')
  vp8l.writeUInt8(0x2f, 20)
  vp8l.writeUInt32LE(((800 - 1) & 0x3fff) | ((((600 - 1) & 0x3fff)) << 14), 21)
  assert.deepEqual(imageSize(vp8l), [800, 600])

  /* AVIF：第一个 ispe 盒 */
  const avif = Buffer.alloc(64)
  avif.write('ftyp', 4, 'ascii'); avif.write('avif', 8, 'ascii')
  avif.write('ispe', 32, 'ascii')
  avif.writeUInt32BE(1920, 40); avif.writeUInt32BE(1080, 44)
  assert.deepEqual(imageSize(avif), [1920, 1080])
  assert.equal(imageMime(avif), 'image/avif')
})

/* ---------- 三、审计：大图 base64 内联必须拦住 ---------- */

const b64 = (kb) => 'data:image/jpeg;base64,' + 'A'.repeat(Math.round(kb * 1024))

test('审计：超过 64KB 的内联 base64 是 blocking error', () => {
  const deck = {
    title: 't',
    slides: [{ id: 'lt_cover_0', elements: [{ type: 'image', id: 'img', left: 0, top: 0, width: 200, height: 100, src: b64(200) }] }],
  }
  const audit = auditDeck(deck)
  const hit = audit.issues.find((i) => i.code === 'image-inlined')
  assert.ok(hit, '应该报 image-inlined')
  assert.equal(hit.severity, 'error')
  assert.equal(audit.pass, false)
  assert.ok(audit.blocking.some((i) => i.code === 'image-inlined'))
})

test('审计：小图标的内联 base64 只算 warning，不拦交付', () => {
  const deck = {
    title: 't',
    slides: [{ id: 'lt_bullets_0', elements: [{ type: 'image', id: 'ico', left: 0, top: 0, width: 24, height: 24, src: b64(8) }] }],
  }
  const audit = auditDeck(deck)
  const hit = audit.issues.find((i) => i.code === 'image-inlined')
  assert.ok(hit)
  assert.equal(hit.severity, 'warning')
  assert.equal(audit.blocking.some((i) => i.code === 'image-inlined'), false)
})

test('审计：媒体仓引用不算内联', () => {
  const deck = {
    title: 't',
    slides: [{ id: 'lt_cover_0', elements: [{ type: 'image', id: 'img', left: 0, top: 0, width: 200, height: 100, src: '/media/' + 'a'.repeat(64) }] }],
  }
  assert.equal(auditDeck(deck).issues.some((i) => i.code === 'image-inlined'), false)
})
