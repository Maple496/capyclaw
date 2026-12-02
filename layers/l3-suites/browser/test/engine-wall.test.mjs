/**
 * 鉴权墙端到端：注入假 playwright（不拉真浏览器），走 navigate / snapshot / tabs / status 的真实代码路径。
 * DSH Web 401 鉴权页是纯文本：快照树为空（total=0），只有 body innerText 能认出它；
 * 正常页（≥3 元素）必须清掉上一堵墙的结论，避免误报 lingering。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createBrowserEngine } from '../src/mcp/engine.mjs'

const WALL_TEXT = 'dsh web authentication required; reopen the URL printed by dsh web.'
const WALL_URL = 'http://127.0.0.1:9212/'
const OK_URL = 'https://a.example/'

function tmpHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-wall-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/* 假页：goto 到回环地址即模拟落在 401 鉴权墙（_wall=true）。
   evaluate 三分支：innerText 探针（observe 薄页读 body）→ readyState 探针 → 快照 raw。
   墙页快照 total=0/text=''；正常页 total=3（observe 见 ≥3 元素直接返回并清墙）。 */
function fakePlaywright() {
  function makePage(url = 'about:blank') {
    const handlers = {}
    const page = {
      _url: url,
      _closed: false,
      _wall: false,
      url() { return this._url },
      async goto(u) { this._url = u; this._wall = String(u).includes('127.0.0.1'); return null },
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
      once(ev, fn) {
        const wrap = (...a) => {
          const arr = handlers[ev] || []
          const i = arr.indexOf(wrap)
          if (i >= 0) arr.splice(i, 1)
          fn(...a)
        }
        ;(handlers[ev] = handlers[ev] || []).push(wrap)
      },
      async close() {
        if (this._closed) return
        this._closed = true
        for (const f of [...(handlers.close || [])]) f()
      },
      async waitForLoadState() {},
      async waitForTimeout() {},
      async evaluate(fn) {
        const src = typeof fn === 'function' ? fn.toString() : String(fn)
        /* 快照函数源码也含 innerText（取可访问名），必须先认它，再认 observe 的 body 探针。 */
        if (src.includes('INTERACTIVE')) {
          return this._wall
            ? { entries: [], lines: [], url: this._url, title: '', total: 0 }
            : { entries: [], lines: ['- link a', '- link b', '- button c'], url: this._url, title: 'T', total: 3 }
        }
        if (src.includes('innerText')) return { ready: 'complete', text: this._wall ? WALL_TEXT : '' }
        if (src.includes('document.readyState')) return 'complete'
        return { entries: [], lines: [], url: this._url, title: '', total: 0 }
      },
      async screenshot() { return Buffer.from('png') },
    }
    return page
  }
  function makeContext() {
    const pages = [makePage()]
    const handlers = {}
    return {
      pages() { return pages.filter((p) => !p._closed) },
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
      async newPage() {
        const p = makePage()
        pages.push(p)
        for (const f of [...(handlers.page || [])]) f(p)
        return p
      },
      async close() { for (const p of pages) await p.close() },
    }
  }
  return { chromium: { async launchPersistentContext() { return makeContext() } } }
}

function noopOps() {
  return { platform: process.platform, selfPid: 1, list: async () => [], kill: async () => {} }
}

function makeEngine(home, pw) {
  return createBrowserEngine({
    hostDir: home,
    config: { headless: true, restoreTabs: true, reapOrphans: true },
    playwright: pw,
    processOps: noopOps(),
  })
}

test('navigate 落到 401 鉴权墙：note/authWall 直达，status 同步暴露', async (t) => {
  const engine = await makeEngine(tmpHome(t), fakePlaywright())
  const out = await engine.navigate({ url: WALL_URL })
  assert.equal(out.authWall, true, 'navigate 应标 authWall')
  assert.match(out.note, /401/, 'note 应点明 401')
  assert.match(out.note, /宿主浏览器/, 'note 应指引去宿主浏览器开带 token 地址')
  assert.match(out.note, /不要重试|别再重试|重试/, 'note 应劝止对着空快照重试')
  assert.ok(out.snapshot.authWall, '快照应携带 authWall 供工具层拼接')
  assert.equal(out.snapshot.elements, 0, '鉴权页快照树为空（纯文本）')
  assert.ok(engine.status().authWall, 'status().authWall 应非空，供工作台覆盖层')
})

test('离开鉴权墙到正常页：墙结论被清掉，不误报', async (t) => {
  const engine = await makeEngine(tmpHome(t), fakePlaywright())
  await engine.navigate({ url: WALL_URL })
  assert.ok(engine.status().authWall)
  const out = await engine.navigate({ url: OK_URL })
  assert.equal(out.authWall, undefined, '正常页不应带 authWall')
  assert.equal(out.note, undefined, '正常页不应带鉴权 note')
  assert.equal(engine.status().authWall, '', 'status 墙结论应清空')
})

test('snapshot 与 tabs 也回报鉴权墙；切回正常标签即清', async (t) => {
  const engine = await makeEngine(tmpHome(t), fakePlaywright())
  const ok = await engine.navigate({ url: OK_URL })
  const wall = await engine.tabsAction({ action: 'new', url: WALL_URL })
  assert.equal(wall.authWall, true, 'tabs new 落墙应标 authWall')
  const snap = await engine.snapshot({})
  assert.ok(snap.authWall, 'snapshot 应回报 authWall')
  assert.ok(snap.note, 'snapshot 应带 note')
  const back = await engine.tabsAction({ action: 'select', tab: ok.tab })
  assert.equal(back.authWall, undefined, '切回正常标签不应带墙')
  assert.equal(engine.status().authWall, '', '活动页是正常标签时 status 墙为空')
})
