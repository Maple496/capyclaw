import { test } from 'node:test'
import assert from 'node:assert/strict'

import { normalizeImageClip, makeElement, patchElement } from '../src/core/text.js'
import { normalizeDeck } from '../src/editor/deck-shape.js'
import { slideOps } from '../src/core/ops/slide.js'

const COVER = { type: 'cover' }
const VALID = { shape: 'rect', range: [[0, 0], [100, 100]] }

test('normalizeImageClip：非法 object-fit 语义归一为 null，合法裁剪范围保留', () => {
  assert.equal(normalizeImageClip(COVER), null)
  assert.equal(normalizeImageClip({ type: 'contain' }), null)
  assert.equal(normalizeImageClip(null), null)
  assert.equal(normalizeImageClip(undefined), null)
  assert.equal(normalizeImageClip('cover'), null)
  assert.equal(normalizeImageClip({ shape: 'rect' }), null)
  assert.equal(normalizeImageClip({ range: [[0, 0], [100, 100]] }), null)
  assert.deepEqual(normalizeImageClip(VALID), VALID)
})

test('makeElement / patchElement：image 不再放行非法 clip', () => {
  const el = makeElement({ type: 'image', src: '/media/x', clip: COVER })
  assert.equal(el.clip, null)
  const ok = makeElement({ type: 'image', src: '/media/x', clip: VALID })
  assert.deepEqual(ok.clip, VALID)
  const target = makeElement({ type: 'image', src: '/media/x' })
  patchElement(target, { clip: COVER })
  assert.equal(target.clip, null)
  patchElement(target, { clip: VALID })
  assert.deepEqual(target.clip, VALID)
})

test('normalizeDeck：旧落库的 {type:cover} 载入闸转 null，正常页保持原引用', () => {
  const bad = { id: 's', elements: [{ id: 'i', type: 'image', src: '/media/x', clip: COVER }] }
  const good = { id: 't', elements: [{ id: 'j', type: 'text', content: '<p>x</p>' }] }
  const out = normalizeDeck({ slides: [bad, good] })
  assert.equal(out.slides[0].elements[0].clip, null)
  assert.equal(out.slides[1], good)
})

test('update-slide / add-slide：整页替换也归一 image clip', () => {
  let captured = null
  const P = {
    getSlides: () => [{ id: 's', elements: [] }],
    updateSlide: (i, s) => { captured = s; return true },
    addSlide: (s) => { captured = s },
  }
  slideOps['update-slide'].run(P, { id: 0, slide: { elements: [{ id: 'i', type: 'image', src: '/media/x', clip: COVER }] } })
  assert.equal(captured.elements[0].clip, null)
  slideOps['add-slide'].run(P, { slide: { elements: [{ id: 'i2', type: 'image', src: '/media/x', clip: COVER }] } })
  assert.equal(captured.elements[0].clip, null)
})