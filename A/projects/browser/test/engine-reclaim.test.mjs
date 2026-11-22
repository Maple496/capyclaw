/**
 * 引擎资源回收与健壮性测试（engine.mjs 稳定性加固回归）。
 * 注入假 playwright（不拉真浏览器），覆盖：
 *   - 截图保留策略（只留最近 N 张，防长会话磁盘无界增长；0=关闭）
 *   - 启动超时兜底（卡死的 launch 不挂住动作队列；迟到成功的上下文被关掉防幽灵浏览器）
 *   - 启动超时 + profile 占用 → 强制清扫后重试
 *   - 关闭超时兜底（卡死的 ctx.close 不挂住回收，强杀占用者，每标签状态兜底清空）
 *   - 登录态保存超时（卡死的 cookies() 不挂住挂起）
 *   - suspend({ifIdleMs}) 入队后复检（刚活动过 / 有人看帧 → 跳过）
 *   - 反复挂起/恢复循环、标签页开关 churn 不累积泄漏
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createBrowserEngine } from '../src/mcp/engine.mjs'

function tmpHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-reclaim-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/* 灵活的假 playwright：可注入 hangClose / hangCookies / launchDelay / hangLaunch / failHost。 */
function fakePlaywright(opts = {}) {
  const { failHost = '', hangClose = false, hangCookies = false, launchDelay = 0, hangLaunch = false } = opts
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
        const wrap = (...a) => { const arr = handlers[ev] || []; const i = arr.indexOf(wrap); if (i >= 0) arr.splice(i, 1); fn(...a) }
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
    const ctx = {
      _closed: false,
      pages() { return pages.filter((p) => !p._closed) },
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
      async newPage() { const p = makePage(); pages.push(p); for (const f of [...(handlers.page || [])]) f(p); return p },
      async addCookies() {},
      async addInitScript() {},
    }
    ctx.cookies = hangCookies ? (() => new Promise(() => {})) : (async () => [])
    ctx.close = async () => {
      if (hangClose) return new Promise(() => {})   /* 卡死的关闭：永不返回 */
      ctx._closed = true
      for (const p of pages) await p.close()
    }
    return ctx
  }
  const pw = {
    chromium: {
      launchPersistentContext() {
        if (hangLaunch) return new Promise(() => {})
        const ctx = makeContext()
        launched.push(ctx)
        if (launchDelay > 0) return new Promise((res) => setTimeout(() => res(ctx), launchDelay))
        return Promise.resolve(ctx)
      },
    },
  }
  return { pw, launched }
}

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
    /* polite:false 关掉礼貌调度等待，测试聚焦回收/超时本身，跑得快。 */
    config: { headless: true, restoreTabs: true, reapOrphans: true, polite: false, loginVault: false, stealth: false, ...extra },
    playwright: pw,
    processOps: ops,
  })
}

const shotFiles = (home) => fs.readdirSync(path.join(home, 'screenshots')).filter((f) => /^shot-.*\.png$/i.test(f))

test('截图保留策略：只留最近 N 张，更旧的删除', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw, { maxScreenshotFiles: 3 })
  await engine.navigate({ url: 'https://a.example/' })
  for (let i = 0; i < 7; i += 1) await engine.screenshot({})
  assert.equal(shotFiles(home).length, 3, '7 张截图只保留最近 3 张，防磁盘无界增长')
  await engine.close()
})

test('maxScreenshotFiles:0 关闭截图清理（保留旧行为可选）', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw, { maxScreenshotFiles: 0 })
  await engine.navigate({ url: 'https://a.example/' })
  for (let i = 0; i < 6; i += 1) await engine.screenshot({})
  assert.equal(shotFiles(home).length, 6, '0 = 不清理')
  await engine.close()
})

test('截图保留：大量截图后目录始终有界（压力）', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw, { maxScreenshotFiles: 5 })
  await engine.navigate({ url: 'https://a.example/' })
  for (let i = 0; i < 40; i += 1) {
    await engine.screenshot({})
    assert.ok(shotFiles(home).length <= 5, '任意时刻截图数都不超上限')
  }
  await engine.close()
})

test('启动超时兜底：卡死的 launch 不挂住 navigate，迟到的上下文被关掉', async (t) => {
  const home = tmpHome(t)
  /* 每个候选都「半启动卡住」：150ms 后才姗姗来迟地成功，但超时上限 30ms。 */
  const { pw, launched } = fakePlaywright({ launchDelay: 150 })
  const engine = await makeEngine(home, pw, { launchTimeoutMs: 30, reapOrphans: false })
  const start = Date.now()
  await assert.rejects(() => engine.navigate({ url: 'https://a.example/' }))
  const elapsed = Date.now() - start
  assert.ok(elapsed < 3000, `应在超时后尽快失败而非挂死（实际 ${elapsed}ms）`)
  assert.ok(launched.length >= 1, '尝试过启动')
  /* 等迟到的启动成功，确认它们都被关掉（不留占着 profile 的幽灵浏览器）。 */
  await new Promise((r) => setTimeout(r, 300))
  for (const ctx of launched) assert.equal(ctx._closed, true, '迟到成功的上下文必须被关掉')
})

test('启动超时 + profile 占用：强制清扫后重试成功', async (t) => {
  const home = tmpHome(t)
  const profileDir = path.join(home, 'profile')
  const base = fakePlaywright()
  let calls = 0
  const pw = {
    chromium: {
      launchPersistentContext(...a) {
        calls += 1
        if (calls === 1) return new Promise(() => {})   /* 首次半启动卡死 → 超时 */
        return base.pw.chromium.launchPersistentContext(...a)
      },
    },
  }
  const ops = noopOps([
    { pid: 2, ppid: 1, commandLine: 'node server.js' },
    { pid: 500, ppid: 2, commandLine: `chrome --user-data-dir=${profileDir}` },
  ])
  const engine = await makeEngine(home, pw, { launchTimeoutMs: 30 }, ops)
  await engine.navigate({ url: 'https://a.example/' })
  assert.equal(calls, 2, '首次超时 + 强清后重试一次成功')
  assert.ok(ops.killed.includes(500), '超时判定有占用者挡路 → 强制清扫')
  assert.equal(engine.status().running, true)
  assert.ok(engine.status().counters.orphansKilled >= 1)
  await engine.close()
})

test('关闭超时兜底：卡死的 ctx.close 不挂住回收，强杀占用者并清空状态', async (t) => {
  const home = tmpHome(t)
  const profileDir = path.join(home, 'profile')
  const { pw } = fakePlaywright({ hangClose: true })
  const ops = noopOps([
    { pid: 2, ppid: 1, commandLine: 'node server.js' },
    { pid: 800, ppid: 2, commandLine: `chrome --user-data-dir=${profileDir}` },
  ])
  const engine = await makeEngine(home, pw, { shutdownTimeoutMs: 40 }, ops)
  await engine.navigate({ url: 'https://a.example/' })
  await engine.tabsAction({ action: 'new', url: 'https://b.example/' })
  const start = Date.now()
  const out = await engine.suspend()
  const elapsed = Date.now() - start
  assert.ok(elapsed < 3000, `挂起应在关闭超时后完成而非挂死（实际 ${elapsed}ms）`)
  assert.equal(out.suspended, true)
  assert.equal(engine.status().running, false)
  assert.ok(ops.killed.includes(800), '关闭超时 → 强杀占用 profile 的进程兜底')
  assert.equal(engine.status().tabs.length, 0, '超时强杀时 close 事件不来，每标签状态也要兜底清空')
})

test('登录态保存超时：卡死的 cookies() 不挂住挂起', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright({ hangCookies: true })
  const engine = await makeEngine(home, pw, { shutdownTimeoutMs: 40, loginVault: true })
  await engine.navigate({ url: 'https://a.example/' })
  const start = Date.now()
  const out = await engine.suspend()
  const elapsed = Date.now() - start
  assert.ok(elapsed < 3000, `保存登录态卡死也应在超时后继续回收（实际 ${elapsed}ms）`)
  assert.equal(out.suspended, true)
  assert.equal(engine.status().running, false)
})

test('suspend 空闲复检：刚活动过 → 跳过（不挂起正在用的浏览器）', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw)
  await engine.navigate({ url: 'https://a.example/' })   /* lastActivity=刚刚 */
  const out = await engine.suspend({ ifIdleMs: 60000 })
  assert.equal(out.suspended, false)
  assert.equal(out.skipped, 'active')
  assert.equal(engine.status().running, true, '仍在运行')
  await engine.close()
})

test('suspend 空闲复检：真正空闲 → 挂起', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw)
  await engine.navigate({ url: 'https://a.example/' })
  await new Promise((r) => setTimeout(r, 40))
  const out = await engine.suspend({ ifIdleMs: 10 })   /* 已空闲 40ms > 10ms */
  assert.equal(out.suspended, true)
  assert.equal(engine.status().running, false)
  await engine.close()
})

test('suspend 空闲复检：有人在看帧 → 跳过', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw)
  await engine.navigate({ url: 'https://a.example/' })
  const unwatch = engine.watchFrames(() => {})   /* 注册一个帧订阅者 */
  await new Promise((r) => setTimeout(r, 40))
  const out = await engine.suspend({ ifIdleMs: 10 })
  assert.equal(out.suspended, false)
  assert.equal(out.skipped, 'watching')
  assert.equal(engine.status().running, true)
  unwatch()
  await engine.close()
})

test('LRU/停服强制挂起不受 ifIdleMs 限制（不传即强制）', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw)
  await engine.navigate({ url: 'https://a.example/' })   /* 刚活动过 */
  const out = await engine.suspend()   /* 不传 ifIdleMs → 强制挂起 */
  assert.equal(out.suspended, true, '强制挂起即使刚活动过也执行')
  assert.equal(engine.status().running, false)
  await engine.close()
})

test('反复挂起/恢复循环：恢复数量始终有界，不累积泄漏（8 轮压力）', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  /* navigate 复用活动页、其余恢复页保留，所以每轮开新页会让在册页 +1；
     稳定性要求是「恢复侧」被 maxRestoreTabs 封顶，循环再多轮也不膨胀。 */
  const engine = await makeEngine(home, pw, { maxRestoreTabs: 2 })
  for (let i = 0; i < 8; i += 1) {
    await engine.navigate({ url: `https://a.example/${i}` })
    await engine.tabsAction({ action: 'new', url: `https://b.example/${i}` })
    const before = engine.status().tabs.length
    await engine.suspend()
    assert.equal(engine.status().running, false)
    assert.equal(engine.status().tabs.length, 0, '挂起后标签状态清空')
    await engine.resume()
    assert.equal(engine.status().running, true)
    assert.equal(engine.status().tabs.length, Math.min(before, 2), `第 ${i} 轮恢复被封顶在 2 页，不随轮数累积`)
  }
  await engine.close()
})

test('标签页开关 churn：关闭的页不残留，挂起/恢复稳定', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw)
  await engine.navigate({ url: 'https://keep.example/' })
  for (let i = 0; i < 12; i += 1) {
    await engine.tabsAction({ action: 'new', url: `https://tmp${i}.example/` })
    const id = engine.status().tabs.find((x) => x.url === `https://tmp${i}.example/`).id
    await engine.tabsAction({ action: 'close', tab: id })
  }
  assert.equal(engine.status().tabs.length, 1, '临时页都关掉了，只剩 keep（close 回调清理各状态）')
  await engine.suspend()
  assert.equal(engine.status().tabs.length, 0)
  await engine.resume()
  assert.equal(engine.status().tabs.length, 1)
  assert.equal(engine.status().tabs[0].url, 'https://keep.example/')
  await engine.close()
})
