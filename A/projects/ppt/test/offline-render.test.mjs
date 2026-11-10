import test from 'node:test'
import assert from 'node:assert/strict'
import { inlineMediaRefs, renderDeckToPngs, findSoffice } from '../src/mcp/tools/domains/offline-render.mjs'

const SHA = 'a'.repeat(64)

const deckWithImage = () => ({
  title: 't',
  slides: [{
    id: 's1',
    background: { type: 'solid', color: '#ffffff' },
    elements: [{
      type: 'image', id: 'img', left: 0, top: 0, width: 100, height: 100,
      /* deck 里存的是路径引用；离线渲染必须先把字节读进来 */
      src: `/api/desktop/works/ppt-bridge/media/${SHA}`,
    }],
  }],
})

test('离线渲染前把 /media/<sha> 引用读成 data URL（自带字节）', async () => {
  const original = globalThis.fetch
  let requested = ''
  globalThis.fetch = async (url) => {
    requested = String(url)
    return {
      ok: true,
      headers: { get: () => 'image/png' },
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    }
  }
  try {
    const deck = deckWithImage()
    const count = await inlineMediaRefs(deck, 'http://127.0.0.1:1234/api/desktop/works/ppt-bridge')
    assert.equal(count, 1)
    assert.match(requested, new RegExp(`/media/${SHA}$`), '应按 base 拼出绝对地址')
    assert.match(deck.slides[0].elements[0].src, /^data:image\/png;base64,/, 'src 应变成 data URL')
  } finally {
    globalThis.fetch = original
  }
})

test('已经是 data: 的图片不会重复读', async () => {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = async () => { calls += 1; throw new Error('不该被调用') }
  try {
    const deck = deckWithImage()
    deck.slides[0].elements[0].src = 'data:image/png;base64,AAAA'
    assert.equal(await inlineMediaRefs(deck, 'http://127.0.0.1:1/x'), 0)
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = original
  }
})

test('离线渲染的页号校验在起外部进程之前完成（失败要快、要准）', async () => {
  const deck = {
    title: 't',
    slides: Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, elements: [] })),
  }
  await assert.rejects(
    () => renderDeckToPngs(deck, { indices: Array.from({ length: 7 }, (_, i) => i), baseUrl: 'http://127.0.0.1:1/x' }),
    /一次最多渲染 6 页/,
  )
  await assert.rejects(
    () => renderDeckToPngs(deck, { indices: [99], baseUrl: 'http://127.0.0.1:1/x' }),
    /页号越界/,
  )
  await assert.rejects(
    () => renderDeckToPngs({ slides: [] }, { indices: [0], baseUrl: 'http://127.0.0.1:1/x' }),
    /没有幻灯片/,
  )
})

test('findSoffice：没装时返回 null，装了时返回可用路径（不猜端口、不猜目录）', async () => {
  const found = await findSoffice()
  if (found === null) return
  assert.equal(typeof found, 'string')
  assert.ok(found.length > 0)
})
