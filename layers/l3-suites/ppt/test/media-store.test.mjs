import test from 'node:test'
import assert from 'node:assert/strict'
import { imageCapability } from '../src/mcp/tools/capabilities/image.mjs'

/* 1×1 PNG：足够过 imageMime / imageSize，且不会让测试变重。 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
)
const DATA_URL = 'data:image/png;base64,' + PNG.toString('base64')
const insert = imageCapability.tools[0].handler

/** 假 ctx：只实现插图真正用到的 assets.put 与 deck.read/write。 */
function fakeCtx(assetsPut) {
  const slides = [{ id: 'lt_cover_0', elements: [] }]
  let seq = 0
  return {
    slides,
    assets: assetsPut ? { put: assetsPut } : undefined,
    deck: {
      read: async () => ({ deck: { slides: structuredClone(slides) } }),
      write: async (ops) => {
        for (const op of ops) {
          if (op.op === 'add-element') {
            slides[op.slide].elements.push({ ...op.element, id: `img-${++seq}` })
          }
        }
        return { ok: true, seq, applied: ops.length }
      },
    },
  }
}

test('插图：宿主有媒体仓就一定写进去，deck 只留 /media/<sha> 引用', async () => {
  const sha = 'b'.repeat(64)
  const ctx = fakeCtx(async () => ({ url: `/media/${sha}`, sha, size: PNG.length }))
  const out = await insert({ src: DATA_URL, slide: 0 }, ctx)
  const img = ctx.slides[0].elements[0]
  assert.equal(img.src, `/media/${sha}`)
  assert.ok(!String(img.src).startsWith('data:'), '不能内联 base64')
  assert.match(out.text, /已存入媒体仓/)
  assert.match(out.text, new RegExp(sha.slice(0, 8)))
  assert.doesNotMatch(out.text, /媒体仓不可用/)
})

test('插图：媒体仓报错时退回 base64，但必须在回执里说清楚', async () => {
  const ctx = fakeCtx(async () => { throw new Error('媒体仓 500：写盘失败') })
  const out = await insert({ src: DATA_URL, slide: 0 }, ctx)
  const img = ctx.slides[0].elements[0]
  assert.match(String(img.src), /^data:image\/png;base64,/)
  assert.match(out.text, /媒体仓不可用/)
  assert.match(out.text, /500/)
})

test('插图：宿主根本没给媒体仓端口，同样明确报告', async () => {
  const ctx = fakeCtx(null)
  const out = await insert({ src: DATA_URL, slide: 0 }, ctx)
  assert.match(out.text, /媒体仓不可用/)
  assert.match(out.text, /没有提供媒体仓端口/)
})
