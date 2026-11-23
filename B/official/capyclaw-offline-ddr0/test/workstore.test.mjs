import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createWorkStoreSource, categoryOfItem, mergeLocalItems } from '../lib/workstore.mjs'
import { createWorkStore } from '@capyclaw/work-store/src'

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ws-bridge-test-')) }

/** 在临时 DSH_HOME 里种一份 ppt deck，返回 env。 */
function seedDeck(home, { sessionId = 's1', deckTitle = '测试演示', slides = 2, workTitle = '' } = {}) {
  const ws = createWorkStore({ env: { DSH_HOME: home } })
  const backend = ws.backendFor({ suite: 'ppt', kind: 'deck', sessionId })
  backend.writeState({
    seq: 1,
    title: workTitle,
    deck: { title: deckTitle, slides: Array.from({ length: slides }, (_, i) => ({ id: `slide-${i}` })) },
  })
  ws.close()
  return { DSH_HOME: home }
}

function fakeMirror() {
  const dir = tmp()
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'files', '00001.js'), '/* DECORATOR-CODE */')
  fs.writeFileSync(path.join(dir, 'files', '00002.js'), '/* WORD-DEC */')
  fs.writeFileSync(path.join(dir, 'files', '00003.js'), '/* WORD-EXAMPLE-PLACEHOLDER */')
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify([
    { key: 'k', method: 'GET', path: '/api/works/works/3686/version/15/js', status: 200, contentType: 'application/javascript', file: '00001.js', size: 20 },
    { key: 'k2', method: 'GET', path: '/api/works/works/3684/version/13/js', status: 200, contentType: 'application/javascript', file: '00002.js', size: 14 },
    { key: 'k3', method: 'GET', path: '/api/works/works/3685/version/1/js', status: 200, contentType: 'application/javascript', file: '00003.js', size: 32 },
  ]))
  return dir
}

/** 种一个预装作品（meta.ddr0），可选存代码。 */
function seedPreinstalled(home, { id, cat, decorator = '', code = null, name = '预装作品', tags = [] } = {}) {
  const ws = createWorkStore({ env: { DSH_HOME: home } })
  const backend = ws.backendFor({
    suite: 'ddr0', kind: cat, sessionId: `ddr0-${id}`,
    title: name, tags, status: 3,
    meta: { ddr0: { id, ref: `WORKS-${id}`, decorator, category: cat, emoji: '', author: 'ddr0', tags } },
  })
  backend.writeState({ seq: 1, title: name, ...(code ? { code } : {}) })
  ws.close()
  return { DSH_HOME: home }
}

test('listItems 把 work-store deck 映射成 ddr0 作品契约', () => {
  const home = tmp()
  const env = seedDeck(home, { deckTitle: '海洋', slides: 3 })
  const src = createWorkStoreSource({ dir: tmp(), mirrorDir: fakeMirror(), env, standalone: true })
  const items = src.listItems()
  assert.equal(items.length, 1)
  const it = items[0]
  assert.equal(it.name, '海洋') // work.title 空 → 取 deck.title
  assert.equal(it.emoji, '📑')
  assert.equal(it.item_type, 'works')
  assert.equal(it.session_id, 's1')
  assert.equal(it.work_id, 'ppt:deck:s1')
  assert.deepEqual(it.view, { kind: 'code', decorator: 'WORKS-3686@15', source: '%%%WORKS-WORKFLOW-SOURCE%%%' })
  assert.equal(it.launch.runtime.decorator, 'WORKS-3686@15')
  assert.match(it.code_url, /^\/api\/works\/works\/\d+\/version\/1\/js$/)
  assert.equal(it.image_url, '')
  assert.ok(Number.isFinite(it.id) && it.id >= 700000)
  src.close()
})

test('getViewSource 返回幻灯片 JSON；getBundle 含 session_id 与数据分节', () => {
  const home = tmp()
  const env = seedDeck(home, { sessionId: 'sess-42', deckTitle: '城市', slides: 4 })
  const src = createWorkStoreSource({ dir: tmp(), mirrorDir: fakeMirror(), env, standalone: true })
  const id = src.listItems()[0].id
  const vs = JSON.parse(src.getViewSource(id))
  assert.equal(vs.slides.length, 4)
  assert.equal(vs.title, '城市')
  const bundle = src.getBundle(id)
  assert.ok(bundle.includes('%%%WORKS-META%%%'))
  assert.ok(bundle.includes('%%%WORKS-WORKFLOW-SOURCE%%%'))
  assert.ok(bundle.includes('"session_id": "sess-42"'))
  assert.ok(bundle.includes('"decorator": "WORKS-3686@15"'))
  src.close()
})

test('数字 id 跨重启稳定（idmap 持久化）', () => {
  const home = tmp()
  const env = seedDeck(home)
  const dataDir = tmp()
  const mirror = fakeMirror()
  const a = createWorkStoreSource({ dir: dataDir, mirrorDir: mirror, env, standalone: true })
  const idA = a.listItems()[0].id
  a.close()
  const b = createWorkStoreSource({ dir: dataDir, mirrorDir: mirror, env, standalone: true })
  const idB = b.listItems()[0].id
  assert.equal(idA, idB)
  assert.ok(fs.existsSync(path.join(dataDir, 'ws-idmap.json')))
  b.close()
})

test('getDecoratorCode 从 mirror 清单解析装饰器代码', () => {
  const home = tmp()
  const env = seedDeck(home)
  const src = createWorkStoreSource({ dir: tmp(), mirrorDir: fakeMirror(), env, standalone: true })
  const code = src.getDecoratorCode()
  assert.ok(Buffer.isBuffer(code))
  assert.equal(code.toString(), '/* DECORATOR-CODE */')
  src.close()
})

test('getItem/has 命中本地作品；未知 id 返回 null', () => {
  const home = tmp()
  const env = seedDeck(home)
  const src = createWorkStoreSource({ dir: tmp(), mirrorDir: fakeMirror(), env, standalone: true })
  const id = src.listItems()[0].id
  assert.equal(src.has(id), true)
  assert.equal(src.getItem(id).name, '测试演示')
  assert.equal(src.has(999999), false)
  assert.equal(src.getItem(999999), null)
  assert.equal(src.getViewSource(999999), '')
  assert.equal(src.getBundle(999999), null)
  src.close()
})

test('work.title 非会话 id 时优先用 work.title', () => {
  const home = tmp()
  const env = seedDeck(home, { workTitle: '会话级标题', deckTitle: 'deck 标题' })
  const src = createWorkStoreSource({ dir: tmp(), mirrorDir: fakeMirror(), env, standalone: true })
  assert.equal(src.listItems()[0].name, '会话级标题')
  src.close()
})

test('空库降级：listItems 返回空数组，不抛错', () => {
  const src = createWorkStoreSource({ dir: tmp(), mirrorDir: fakeMirror(), env: { DSH_HOME: tmp() }, standalone: true })
  assert.deepEqual(src.listItems(), [])
  src.close()
})

test('门类推导：显式 category > 装饰器 > 标签关键词', () => {
  assert.equal(categoryOfItem({ view: { decorator: 'WORKS-3686@15' } }), 'ppt')
  assert.equal(categoryOfItem({ view: { decorator: 'WORKS-3684@13' } }), 'word')
  assert.equal(categoryOfItem({ view: { decorator: 'WORKS-3881@2' } }), 'excel')
  assert.equal(categoryOfItem({ view: { decorator: 'WORKS-3579@7' } }), 'draw')
  assert.equal(categoryOfItem({ category: 'game', view: { decorator: 'WORKS-3686@15' } }), 'game')
  assert.equal(categoryOfItem({ tags: '游戏,生存,像素' }), 'game')
  assert.equal(categoryOfItem({ tags: '桌面应用,录屏' }), 'desktop_app')
  assert.equal(categoryOfItem({ tags: '外接,示例' }), null)
  assert.equal(categoryOfItem(null), null)
})

test('work-store 作品带 category=ppt 与门类标签', () => {
  const home = tmp()
  const env = seedDeck(home)
  const src = createWorkStoreSource({ dir: tmp(), mirrorDir: fakeMirror(), env, standalone: true })
  const it = src.listItems()[0]
  assert.equal(it.category, 'ppt')
  assert.equal(categoryOfItem(it), 'ppt')
  assert.match(it.tags, /PPT/)
  src.close()
})

test('分区列表只前置本频道本地作品；收藏/搜索前置全部', () => {
  const ppt = { id: 700000, category: 'ppt', tags: 'PPT,本地' }
  const game = { id: 900001, tags: '游戏,休闲' }
  const word = { id: 900002, view: { decorator: 'WORKS-3684@13' } }
  const locals = [ppt, game, word]
  const body = { items: [{ id: 1 }], total: 1 }
  const pptList = mergeLocalItems('/api/community/category/ppt', body, '?limit=30&offset=0', locals)
  assert.deepEqual(pptList.items.map((i) => i.id), [700000, 1])
  assert.equal(pptList.total, 2)
  const wordList = mergeLocalItems('/api/community/category/word', body, '', locals)
  assert.deepEqual(wordList.items.map((i) => i.id), [900002, 1])
  const gameList = mergeLocalItems('/api/community/category/game', body, '', locals)
  assert.deepEqual(gameList.items.map((i) => i.id), [900001, 1])
  const skillList = mergeLocalItems('/api/community/category/skill', body, '', locals)
  assert.deepEqual(skillList.items.map((i) => i.id), [1])
  assert.equal(skillList.total, 1)
  const fav = mergeLocalItems('/api/my/favorites', body, '', locals)
  assert.deepEqual(fav.items.map((i) => i.id), [700000, 900001, 900002, 1])
  assert.equal(fav.total, 4)
  const search = mergeLocalItems('/api/search', body, '', locals)
  assert.equal(search.items.length, 4)
})

test('深翻页与非列表端点不合并', () => {
  const locals = [{ id: 700000, category: 'ppt' }]
  const body = { items: [{ id: 1 }], total: 1 }
  assert.equal(mergeLocalItems('/api/community/category/ppt', body, '?offset=30', locals), body)
  assert.equal(mergeLocalItems('/api/works/1', body, '', locals), body)
  assert.equal(mergeLocalItems('/api/community/category/ppt', null, '', locals), null)
})

test('预装代码作品：门类/标记/库内代码自包含', () => {
  const home = tmp()
  const env = seedPreinstalled(home, { id: 3392, cat: 'game', code: '/* GAME-CODE */', name: '猫咪幸存者', tags: ['游戏', '生存'] })
  const src = createWorkStoreSource({ dir: tmp(), mirrorDir: fakeMirror(), env, standalone: true })
  const it = src.listItems()[0]
  assert.equal(it.category, 'game')
  assert.equal(it.local_kind, 'preinstalled')
  assert.equal(it.ddr0_id, 3392)
  assert.equal(it.preinstalled, true)
  assert.equal(it.name, '猫咪幸存者')
  assert.deepEqual(it.view, { kind: 'code' }) // 无装饰器 → SPA 直接跑 code_url
  assert.equal(src.getCode(it.id).toString(), '/* GAME-CODE */')
  assert.equal(src.getViewSource(it.id), '')
  const bundle = src.getBundle(it.id)
  assert.ok(bundle.includes('%%%WORKS-CODE%%%'))
  assert.ok(bundle.includes('/* GAME-CODE */'))
  assert.ok(bundle.includes('"ddr0_id": 3392'))
  src.close()
})

test('预装装饰器作品：装饰器按 meta 解析 mirror；代码回退 mirror 同 id', () => {
  const home = tmp()
  const env = seedPreinstalled(home, { id: 3685, cat: 'word', decorator: 'WORKS-3684@13', name: 'Canvas 示例', tags: ['word'] })
  const src = createWorkStoreSource({ dir: tmp(), mirrorDir: fakeMirror(), env, standalone: true })
  const it = src.listItems()[0]
  assert.equal(it.category, 'word')
  assert.equal(it.view.decorator, 'WORKS-3684@13')
  assert.equal(src.getDecoratorCode(it.id).toString(), '/* WORD-DEC */')
  // 库里没存 code → 回退 mirror 里 3685 自己的 /js
  assert.equal(src.getCode(it.id).toString(), '/* WORD-EXAMPLE-PLACEHOLDER */')
  assert.equal(src.getViewSource(it.id), '') // 镜像无 view_source，不造假
  src.close()
})

test('预装与镜像同 id 去重：本地优先，total 不双计', () => {
  const locals = [{ id: 700000, category: 'ppt', ddr0_id: 3687 }]
  const body = { items: [{ id: 3687 }, { id: 1 }], total: 2 }
  const ppt = mergeLocalItems('/api/community/category/ppt', body, '', locals)
  assert.deepEqual(ppt.items.map((i) => i.id), [700000, 1])
  assert.equal(ppt.total, 2) // 2 + 1(本地) - 1(镜像重复)
  const fav = mergeLocalItems('/api/my/favorites', body, '', locals)
  assert.deepEqual(fav.items.map((i) => i.id), [700000, 1])
  assert.equal(fav.total, 2)
})

test('列表描述截断（本地+镜像），详情不截断', () => {
  const long = 'x'.repeat(300)
  const locals = [{ id: 700000, category: 'ppt', description: long }]
  const body = { items: [{ id: 1, description: long }], total: 1 }
  const merged = mergeLocalItems('/api/my/favorites', body, '', locals)
  for (const it of merged.items) {
    assert.equal(it.description.length, 140)
    assert.equal(it.description_truncated, true)
    assert.equal(it.description_next_offset, 140)
  }
  // 短描述不动
  const short = mergeLocalItems('/api/my/favorites', { items: [{ id: 2, description: '短' }], total: 1 }, '', [{ id: 700001, category: 'ppt', description: '短' }])
  assert.equal(short.items[0].description, '短')
  assert.equal(short.items[0].description_truncated, undefined)
})

test('标题解析持久化：冷启动不再读整份 deck', () => {
  const home = tmp()
  const dir = tmp()
  const env = seedDeck(home, { workTitle: '', deckTitle: '持久化标题' })
  const a = createWorkStoreSource({ dir, mirrorDir: fakeMirror(), env, standalone: true })
  assert.equal(a.listItems()[0].name, '持久化标题')
  a.close()
  const idmap = JSON.parse(fs.readFileSync(path.join(dir, 'ws-idmap.json'), 'utf8'))
  assert.ok(idmap.titles && Object.values(idmap.titles).some((t) => t.title === '持久化标题'))
  // 新句柄（冷启动）靠持久化 titles 直接拿到标题
  const b = createWorkStoreSource({ dir, mirrorDir: fakeMirror(), env, standalone: true })
  assert.equal(b.listItems()[0].name, '持久化标题')
  b.close()
})

/* ---------------- V2-1 单实例门控（standalone 显式声明才自开） ---------------- */

test('V2-1 门控：宿主内（非 standalone）无注入服务时不自开句柄，降级为空', () => {
  const home = tmp()
  const env = seedDeck(home, { deckTitle: '不该被读到' })
  // 不传 store、不声明 standalone：即使 env 里已种了 deck，也拒绝自开第二实例。
  const src = createWorkStoreSource({ dir: tmp(), mirrorDir: fakeMirror(), env })
  assert.equal(src.enabled, false)
  assert.deepEqual(src.listItems(), [])
  src.close()
})

test('standalone 显式声明时才自开单实例（离线单装可用）', () => {
  const home = tmp()
  const env = seedDeck(home, { deckTitle: '独立可读' })
  const src = createWorkStoreSource({ dir: tmp(), mirrorDir: fakeMirror(), env, standalone: true })
  assert.equal(src.enabled, true)
  assert.equal(src.listItems()[0].name, '独立可读')
  src.close()
})

test('注入共享服务优先于 standalone：用注入句柄，close 不关共享服务（V2-1）', () => {
  const home = tmp()
  const env = seedDeck(home, { deckTitle: '共享句柄' })
  const ws = createWorkStore({ env })
  const src = createWorkStoreSource({ dir: tmp(), mirrorDir: fakeMirror(), env, store: ws, standalone: true })
  assert.equal(src.enabled, true)
  assert.equal(src.listItems()[0].name, '共享句柄')
  src.close() // 注入式：不负责 close 共享服务
  assert.ok(ws.listWorks({ limit: 1 }).total >= 1, '共享服务未被 src.close 关掉')
  ws.close()
})
