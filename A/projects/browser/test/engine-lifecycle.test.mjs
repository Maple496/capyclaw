/**
 * 引擎生命周期单测：标签页日志落盘 + 重启恢复 + 挂起/重置语义。
 * 注入假 playwright（不拉真浏览器）：只模拟 launchPersistentContext / page 的最小方法面，
 * 覆盖 navigate / tabsAction(new) / suspend / resume / close 的真实代码路径。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createBrowserEngine } from '../src/mcp/engine.mjs'

function tmpHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-lifecycle-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/* 假 playwright：一个持久上下文 = 一个空白页起步；newPage 触发 'page' 事件；
   close 关闭所有页（触发各页 'close'）。evaluate 区分 readyState 探针与快照函数。 */
function fakePlaywright(failHost = '') {
  const launched = []
  function makePage(url = 'about:blank') {
    const handlers = {}
    const page = {
      _url: url,
      _closed: false,
      url() { return this._url },
      async goto(u) {
        if (failHost && String(u).includes(failHost)) throw new Error('net::ERR_NAME_NOT_RESOLVED')
        this._url = u
        return null
      },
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
        if (src.includes('document.readyState')) return 'complete'
        return { entries: [], lines: ['- page'], url: this._url, title: 'T', total: 1 }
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
  const pw = {
    chromium: {
      async launchPersistentContext() { const ctx = makeContext(); launched.push(ctx); return ctx },
    },
  }
  return { pw, launched }
}

/* 假进程操作面：默认空进程表（不触发真系统枚举）；可注入进程表测孤儿清扫。 */
function noopOps(procs = [], { selfPid = 1 } = {}) {
  const killed = []
  let listCalls = 0
  return {
    platform: process.platform, selfPid, killed,
    get listCalls() { return listCalls },
    list: async () => { listCalls += 1; return procs },
    kill: async (pid) => { killed.push(pid) },
  }
}

function makeEngine(home, pw, extra = {}, ops = noopOps()) {
  return createBrowserEngine({
    hostDir: home,
    config: { headless: true, restoreTabs: true, reapOrphans: true, ...extra },
    playwright: pw,
    processOps: ops,
  })
}

test('挂起落盘标签日志，重启恢复标签页与活动页', async (t) => {
  const home = tmpHome(t)
  const { pw, launched } = fakePlaywright()
  const engine = await makeEngine(home, pw)

  await engine.navigate({ url: 'https://a.example/' })
  await engine.tabsAction({ action: 'new', url: 'https://b.example/' })
  const st0 = engine.status()
  assert.equal(st0.tabs.length, 2)
  assert.equal(st0.tabs.find((x) => x.active).url, 'https://b.example/', '活动页应是最后打开的 b')

  const out = await engine.suspend()
  assert.equal(out.suspended, true)
  assert.equal(engine.status().running, false, '挂起后浏览器进程已释放')
  assert.equal(engine.status().restorable, true, '留有可恢复日志')

  const journal = JSON.parse(fs.readFileSync(path.join(home, 'tabs.json'), 'utf8'))
  assert.deepEqual(journal.tabs.map((x) => x.url), ['https://a.example/', 'https://b.example/'])
  assert.equal(journal.activeUrl, 'https://b.example/')

  const r = await engine.resume()
  assert.equal(r.resumed, true)
  assert.equal(launched.length, 2, 'resume 重新拉起了一个上下文')
  const st1 = engine.status()
  assert.equal(st1.running, true)
  assert.deepEqual(st1.tabs.map((x) => x.url).sort(), ['https://a.example/', 'https://b.example/'])
  assert.equal(st1.tabs.find((x) => x.active).url, 'https://b.example/', '活动页恢复到 b')

  await engine.close()
})

test('显式 close 清空标签日志（重置不恢复）', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw)

  await engine.navigate({ url: 'https://a.example/' })
  const out = await engine.close()
  assert.equal(out.closed, true)
  assert.equal(fs.existsSync(path.join(home, 'tabs.json')), false, '重置应删掉标签日志')
  assert.equal(engine.status().restorable, false)

  await engine.resume()
  const st = engine.status()
  assert.equal(st.tabs.length, 1, '重置后只剩一个空白页')
  assert.equal(st.tabs[0].url, 'about:blank')
  await engine.close()
})

test('restoreTabs:false 时重启不恢复标签页', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw, { restoreTabs: false })

  await engine.navigate({ url: 'https://a.example/' })
  await engine.suspend()
  assert.equal(fs.existsSync(path.join(home, 'tabs.json')), true, '日志仍落盘')
  assert.equal(engine.status().restorable, false, '但 restoreTabs 关闭→不可恢复')

  await engine.resume()
  const st = engine.status()
  assert.equal(st.tabs.length, 1)
  assert.equal(st.tabs[0].url, 'about:blank', '不恢复旧标签')
  await engine.close()
})

test('status 暴露 lastActivity 与 restorable，且随动作更新', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw)

  const before = engine.status().lastActivity
  assert.equal(typeof before, 'number')
  await new Promise((r) => setTimeout(r, 5))
  await engine.navigate({ url: 'https://a.example/' })
  const after = engine.status().lastActivity
  assert.ok(after >= before, '动作应刷新 lastActivity')

  await engine.suspend()
  assert.equal(engine.status().restorable, true)
  await engine.close()
  assert.equal(engine.status().restorable, false)
})

test('恢复尽力而为：死链跳过，不阻塞其余标签页', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright('fail.example')
  const engine = await makeEngine(home, pw)
  await engine.navigate({ url: 'https://a.example/' })
  await engine.tabsAction({ action: 'new', url: 'https://b.example/' })
  await engine.suspend()

  /* 篡改日志：在中间插入一个 goto 会失败的地址。 */
  const journal = JSON.parse(fs.readFileSync(path.join(home, 'tabs.json'), 'utf8'))
  journal.tabs.splice(1, 0, { id: 'X', url: 'https://fail.example/' })
  fs.writeFileSync(path.join(home, 'tabs.json'), JSON.stringify(journal))

  await engine.resume()
  const st = engine.status()
  assert.deepEqual(st.tabs.map((x) => x.url).sort(), ['https://a.example/', 'https://b.example/'], '死链被跳过且不留空白孤儿页，其余恢复')
  await engine.close()
})

test('恢复上限：只恢复最近 N 个，活动页即使更早也保留', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw, { maxRestoreTabs: 2 })
  await engine.navigate({ url: 'https://a.example/' })
  await engine.tabsAction({ action: 'new', url: 'https://b.example/' })
  await engine.tabsAction({ action: 'new', url: 'https://c.example/' })
  await engine.tabsAction({ action: 'new', url: 'https://d.example/' })
  /* 把活动页切回最早的 a：上限只留 2 个时，a 必须挤进保留位。 */
  const tabsBefore = engine.status().tabs
  const idA = tabsBefore.find((x) => x.url === 'https://a.example/').id
  await engine.tabsAction({ action: 'select', tab: idA })
  assert.equal(engine.status().tabs.length, 4, '新开标签页本身不受上限约束')

  await engine.suspend()
  const journal = JSON.parse(fs.readFileSync(path.join(home, 'tabs.json'), 'utf8'))
  assert.deepEqual(journal.tabs.map((x) => x.url), ['https://a.example/', 'https://d.example/'], '日志按上限裁剪：最近一位 + 活动页')
  assert.equal(journal.activeUrl, 'https://a.example/')

  const r = await engine.resume()
  const st = engine.status()
  assert.equal(st.tabs.length, 2, '恢复出来的页数有上界')
  assert.deepEqual(st.tabs.map((x) => x.url).sort(), ['https://a.example/', 'https://d.example/'])
  assert.equal(st.tabs.find((x) => x.active).url, 'https://a.example/', '活动页仍是 a')
  assert.deepEqual(r.restore, { restored: 2, skipped: 2 }, '如实报告恢复了几页、按上限跳过了几页')
  assert.equal(st.restoreLimit, 2)
  await engine.close()
})

test('旧版超大标签日志：读取时裁到上限，0 表示不限', async (t) => {
  const home = tmpHome(t)
  const urls = Array.from({ length: 6 }, (_, i) => `https://p${i}.example/`)
  const writeJournalFile = (active) => fs.writeFileSync(path.join(home, 'tabs.json'),
    JSON.stringify({ tabs: urls.map((url, i) => ({ id: `T${i + 1}`, url })), activeUrl: active }))

  /* 没设置上限的旧日志（比如旧版本留下的 50 个页）也要被裁：恢复成本从读取处就有界。 */
  writeJournalFile(urls[5])
  const capped = await makeEngine(home, fakePlaywright().pw, { maxRestoreTabs: 3 })
  await capped.resume()
  assert.deepEqual(capped.status().tabs.map((x) => x.url), ['https://p3.example/', 'https://p4.example/', 'https://p5.example/'], '只恢复最近 3 个')
  await capped.close()

  /* 0 = 不限：全部恢复（遗留行为仍然可选）。 */
  writeJournalFile(urls[5])
  const unlimited = await makeEngine(home, fakePlaywright().pw, { maxRestoreTabs: 0 })
  await unlimited.resume()
  assert.equal(unlimited.status().tabs.length, 6, '0 表示恢复全部')
  await unlimited.close()
})

test('孤儿兜底：启动撞 profile 锁 → 强制清扫占用者后重试成功', async (t) => {
  const home = tmpHome(t)
  const profileDir = path.join(home, 'profile')
  const { pw: base, launched } = fakePlaywright()
  let calls = 0
  const pw = {
    chromium: {
      async launchPersistentContext(...a) {
        calls += 1
        if (calls === 1) throw new Error('Failed to launch the browser process! ProcessSingleton: profile appears to be in use')
        return base.chromium.launchPersistentContext(...a)
      },
    },
  }
  /* 占用者父进程活着（pid2 在表里）→ 常规清扫不杀它，首次启动撞锁；强制档才杀。 */
  const ops = noopOps([
    { pid: 2, ppid: 1, commandLine: 'node server.js' },
    { pid: 500, ppid: 2, commandLine: `chrome --user-data-dir=${profileDir}` },
  ])
  const engine = await makeEngine(home, pw, {}, ops)

  await engine.navigate({ url: 'https://a.example/' })
  assert.equal(calls, 2, '首次撞锁 + 强清后重试一次')
  assert.equal(launched.length, 1, '最终成功拉起一个上下文')
  assert.deepEqual(ops.killed, [500], '强制清扫杀掉了占用 profile 的进程')
  assert.equal(engine.status().counters.orphansKilled, 1)
  assert.equal(engine.status().running, true)
  await engine.close()
})

test('启动不再常规清扫进程表（Windows 枚举一次 ~600ms，只在撞锁时才清）', async (t) => {
  const home = tmpHome(t)
  const profileDir = path.join(home, 'profile')
  const { pw } = fakePlaywright()
  const ops = noopOps([
    { pid: 2, ppid: 1, commandLine: 'node server.js' },
    { pid: 600, ppid: 999, commandLine: `chrome --user-data-dir=${profileDir}` },  // 真孤儿
    { pid: 700, ppid: 2, commandLine: `chrome --user-data-dir=${profileDir}` },    // 活宿主：不杀
  ])
  const engine = await makeEngine(home, pw, {}, ops)
  await engine.navigate({ url: 'https://a.example/' })
  assert.equal(ops.listCalls, 0, '每次启动都枚举进程等于白付几百毫秒，常规路径不查')
  assert.deepEqual(ops.killed, [], '常规启动不杀任何进程')
  await engine.close()
})

test('reapOrphans:false 关闭孤儿清扫（不枚举进程）', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const ops = noopOps([{ pid: 600, ppid: 999, commandLine: `chrome --user-data-dir=${path.join(home, 'profile')}` }])
  const engine = await makeEngine(home, pw, { reapOrphans: false }, ops)
  await engine.navigate({ url: 'https://a.example/' })
  assert.equal(ops.listCalls, 0, '关闭后不做任何进程枚举')
  assert.deepEqual(ops.killed, [])
  await engine.close()
})
