/* 稿件图片只做「引用」：字节进媒体仓，文本里只留 @media/<sha>。
 * 这条约束是硬的——base64 一旦进文本，读稿/改稿的 token 会随图片爆炸。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { landImages, landImagesInOps, expandMediaRefs, expandDeckMediaRefs } from '../src/mcp/tools/domains/manuscript-media.mjs'
import { compileManuscript } from '../src/core/manuscript/compile.mjs'
import { auditDeck } from '../src/core/audit.js'

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const SHA = 'a'.repeat(64)
const fakeCtx = {}

test('本地文件被改成 @media/<sha> 引用，字节进 media 映射', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ppt-media-'))
  const file = join(dir, 'logo.png')
  writeFileSync(file, PNG_1PX)

  const r = await landImages(`## 封面 {#p1 layout=cover}\n![logo](${file})`, fakeCtx)

  assert.equal(r.landed, 1)
  assert.match(r.text, /!\[logo\]\(@media\/[a-f0-9]{64}\)/)
  assert.equal(r.text.includes('base64'), false)
  const [sha] = Object.keys(r.media)
  assert.equal(sha.length, 64)
  assert.equal(r.media[sha].mime, 'image/png')
  assert.equal(Buffer.from(r.media[sha].data, 'base64').length, PNG_1PX.length)
})

test('已经是引用（@media / /media / /assets / data:）的原样保留，不重复读字节', async () => {
  const src = [
    `![a](@media/${SHA})`,
    `![b](/api/desktop/works/ppt-bridge/media/${SHA})`,
    `![c](/assets/${'b'.repeat(64)})`,
    `![d](data:image/png;base64,AAAA)`,
  ].join('\n')
  const r = await landImages(src, fakeCtx)
  assert.equal(r.landed, 0)
  assert.equal(r.text, src)
  assert.deepEqual(r.media, {})
})

test('读不到图时移除并报 image-failed，不静默', async () => {
  const findings = []
  const r = await landImages('![坏图](https://example.invalid/x.png)', fakeCtx, findings)
  assert.equal(r.landed, 0)
  assert.equal(r.failed, 1)
  assert.equal(r.text.includes('!['), false)
  assert.equal(findings[0].kind, 'image-failed')
  assert.match(findings[0].message, /没能落地/)
})

test('块级操作里的图片同样只留引用，其它字段不受影响', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ppt-media-'))
  const file = join(dir, 'a.png')
  writeFileSync(file, PNG_1PX)
  const r = await landImagesInOps([
    { op: 'replace', id: 'p1', text: `title: 封面\n![a](${file})` },
    { op: 'remove', id: 'p2' },
  ], fakeCtx)
  assert.equal(r.landed, 1)
  assert.match(r.ops[0].text, /@media\/[a-f0-9]{64}/)
  assert.deepEqual(r.ops[1], { op: 'remove', id: 'p2' })
  assert.equal(Object.keys(r.media).length, 1)
})

test('展开：@media/<sha> 变成 <base>/media/<sha>，其它 src 不动', () => {
  const deck = {
    slides: [
      { elements: [{ type: 'image', src: `@media/${SHA}` }, { type: 'image', src: '/assets/x' }] },
    ],
  }
  const n = expandMediaRefs(deck, '/api/desktop/works/ppt-bridge')
  assert.equal(n, 1)
  assert.equal(deck.slides[0].elements[0].src, `/api/desktop/works/ppt-bridge/media/${SHA}`)
  assert.equal(deck.slides[0].elements[1].src, '/assets/x')
})

test('expandDeckMediaRefs 返回 deck 副本（不是「改了几处」的数字），原对象不动', () => {
  /* 回归：曾经把 expandMediaRefs 的返回值当 deck 用（它是数字），
     「期望 deck」变成空 → inSync 永远 false、每次写入都挂 deck-rebased 假警告。 */
  const deck = {
    title: 't',
    slides: [{ id: 's1', elements: [{ type: 'image', id: 'i1', src: `@media/${SHA}` }] }],
  }
  const out = expandDeckMediaRefs(deck, '/api/desktop/works/ppt-bridge')
  assert.equal(typeof out, 'object')
  assert.equal(Array.isArray(out.slides), true)
  assert.equal(out.slides.length, 1)
  assert.equal(out.slides[0].elements[0].src, `/api/desktop/works/ppt-bridge/media/${SHA}`)
  /* 原对象保持引用形态，不被就地改 */
  assert.equal(deck.slides[0].elements[0].src, `@media/${SHA}`)
  /* 同样的 deck 展开后文字投影应完全一致：inSync 判断才有意义 */
  const textOf = (d) => JSON.stringify(d.slides.map((s) => (s.elements || []).map((e) => String(e.content ?? e.text ?? ''))))
  assert.equal(textOf(out), textOf(deck))
})

test('审计：外链报 image-src，内联报 image-inlined，引用不报', () => {
  const mk = (src) => ({ title: 't', slides: [{ id: 's1', elements: [{ type: 'image', id: 'i1', src, left: 0, top: 0, width: 10, height: 10 }] }] })
  const ext = auditDeck(mk('https://x/y.png'))
  assert.ok(ext.issues.some((i) => i.code === 'image-src'))
  const inline = auditDeck(mk('data:image/png;base64,AAAA'))
  assert.ok(inline.issues.some((i) => i.code === 'image-inlined'))
  const ref = auditDeck(mk(`/api/desktop/works/ppt-bridge/media/${SHA}`))
  assert.equal(ref.issues.some((i) => i.code === 'image-src' || i.code === 'image-inlined'), false)
})

test('编译后的 deck 里图片 src 仍是引用，不含 base64', () => {
  const src = `---\ntitle: t\n---\n## 封面 {#p1 layout=cover}\ntitle: 标题\n![图](@media/${SHA})\n`
  const c = compileManuscript(src)
  const el = c.deck.slides[0].elements.find((e) => e.type === 'image')
  assert.equal(el.src, `@media/${SHA}`)
  assert.equal(JSON.stringify(c.deck).includes('base64'), false)
})

/* 我们曾经自己在 Accept 里要 avif，又在校验里拒绝 avif——Microsoft 的 /is/image 就这样被判成「不是图片」。
 * 认出来比拒绝有用：Chromium 能渲染，至少图能显示。 */
test('AVIF 字节能认出来并落地（ftyp 品牌嗅探）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ppt-media-avif-'))
  const file = join(dir, 'photo.avif')
  const avif = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x20]),
    Buffer.from('ftypavif', 'ascii'),
    Buffer.alloc(64, 7),
  ])
  writeFileSync(file, avif)

  const r = await landImages(`![照片](${file})`, fakeCtx)

  assert.equal(r.landed, 1)
  const [sha] = Object.keys(r.media)
  assert.equal(r.media[sha].mime, 'image/avif')
})

test('落地失败会带上 field/ref/reason，方便据实告诉用户', async () => {
  const findings = []
  const r = await landImages('![封面图](Z:\\nope\\missing.png)', fakeCtx, findings)

  assert.equal(r.landed, 0)
  assert.equal(r.failed, 1)
  assert.equal(r.failures.length, 1)
  assert.equal(r.failures[0].field, '封面图')
  assert.match(r.failures[0].ref, /missing\.png$/)
  assert.ok(r.failures[0].reason.length > 0)
  assert.equal(r.text.includes('!['), false)
})

test('审计：图片没有地址时报 error image-missing（页面其实空白）', () => {
  const deck = { title: 't', slides: [{ id: 's1', elements: [{ type: 'image', id: 'i1', left: 0, top: 0, width: 10, height: 10 }] }] }
  const r = auditDeck(deck)
  const issue = r.issues.find((i) => i.code === 'image-missing')
  assert.ok(issue)
  assert.equal(issue.severity, 'error')
})
