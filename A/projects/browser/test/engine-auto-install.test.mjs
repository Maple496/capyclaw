/**
 * 引擎跨平台内核兜底集成单测：注入假 playwright（首启缺内核）+ 假安装器，
 * 覆盖「缺内核→自动装→重试成功」「关闭自动安装」「非缺内核不触发」「装失败回落」「只试一次」。
 * 不真下载浏览器、不拉真进程。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createBrowserEngine } from '../src/mcp/engine.mjs'

function tmpHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-autoinstall-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/* 假 playwright：state.installed=false 时每次 launch 都抛「缺内核」（所有候选都失败，
   才会走到自动安装）；安装器置 installed=true 后成功。alwaysError 非空时每次都以该文案失败。 */
function fakePw({ state = { installed: true }, alwaysError = '' } = {}) {
  let calls = 0
  const launched = []
  function makePage(url = 'about:blank') {
    const handlers = {}
    return {
      _url: url, _closed: false,
      url() { return this._url },
      async goto(u) { this._url = u; return null },
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
      once(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
      async close() { this._closed = true; for (const f of [...(handlers.close || [])]) f() },
      async waitForLoadState() {},
      async waitForTimeout() {},
      async evaluate(fn) {
        const src = typeof fn === 'function' ? fn.toString() : String(fn)
        if (src.includes('document.readyState')) return 'complete'
        return { entries: [], lines: ['- page'], url: this._url, title: 'T', total: 1 }
      },
      async screenshot() { return Buffer.from('png') },
    }
  }
  function makeContext() {
    const pages = [makePage()]
    const handlers = {}
    return {
      pages() { return pages.filter((p) => !p._closed) },
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
      async newPage() { const p = makePage(); pages.push(p); for (const f of [...(handlers.page || [])]) f(p); return p },
      async close() { for (const p of pages) await p.close() },
    }
  }
  const pw = {
    chromium: {
      async launchPersistentContext() {
        calls += 1
        if (alwaysError) throw new Error(alwaysError)
        if (!state.installed) throw new Error("browserType.launchPersistentContext: Executable doesn't exist at /Users/x/Library/Caches/ms-playwright/chromium-1234/chrome-mac/Chromium.app/Contents/MacOS/Chromium")
        const ctx = makeContext(); launched.push(ctx); return ctx
      },
    },
  }
  return { pw, launched, get calls() { return calls } }
}

function noopOps() {
  return { platform: process.platform, selfPid: 1, killed: [], list: async () => [], kill: async () => {} }
}

const BASE_CFG = { headless: true, stealth: false, loginVault: false, restoreTabs: false, humanize: false, reapOrphans: false }

function makeEngine(home, pw, extra = {}, installBrowser) {
  return createBrowserEngine({ hostDir: home, config: { ...BASE_CFG, ...extra }, playwright: pw, processOps: noopOps(), installBrowser })
}

test('缺内核 → 自动装一次 Chromium → 重试启动成功', async (t) => {
  const home = tmpHome(t)
  const state = { installed: false }
  const { pw, launched } = fakePw({ state })
  const installCalls = []
  const engine = await makeEngine(home, pw, {}, async (opts) => { installCalls.push(opts); state.installed = true; return { ok: true, code: 0, log: '' } })
  await engine.navigate({ url: 'https://a.example/' })
  assert.equal(installCalls.length, 1, '触发了一次自动安装')
  assert.equal(launched.length, 1, '安装后重试拉起了一个上下文')
  assert.equal(engine.status().running, true)
  await engine.close()
})

test('autoInstallBrowser:false → 不安装，直接报 ENGINE_LAUNCH_FAILED', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePw({ state: { installed: false } })
  const installCalls = []
  const engine = await makeEngine(home, pw, { autoInstallBrowser: false }, async (o) => { installCalls.push(o); return { ok: true, code: 0, log: '' } })
  await assert.rejects(() => engine.navigate({ url: 'https://a.example/' }), (e) => /浏览器启动失败/.test(String(e.message)))
  assert.equal(installCalls.length, 0, '关闭后不触发安装')
  await engine.close()
})

test('非缺内核错误（普通启动失败）→ 不触发自动安装', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePw({ alwaysError: 'Failed to create a ProcessSingleton for your profile directory' })
  const installCalls = []
  const engine = await makeEngine(home, pw, {}, async (o) => { installCalls.push(o); return { ok: true, code: 0, log: '' } })
  await assert.rejects(() => engine.navigate({ url: 'https://a.example/' }), (e) => /浏览器启动失败/.test(String(e.message)))
  assert.equal(installCalls.length, 0, '撞锁等非缺内核错误不装浏览器')
  await engine.close()
})

test('自动安装失败 → 回落 ENGINE_LAUNCH_FAILED，提示含安装失败原因', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePw({ state: { installed: false } })
  const engine = await makeEngine(home, pw, {}, async () => ({ ok: false, code: 1, log: 'network boom', timedOut: false }))
  await assert.rejects(() => engine.navigate({ url: 'https://a.example/' }), (e) => /自动安装 Chromium 失败/.test(String(e.hint || e.message)))
  await engine.close()
})

test('装后仍缺内核 → 只试一次，不死循环', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePw({ alwaysError: "Executable doesn't exist at /x/Chromium" })
  const installCalls = []
  const engine = await makeEngine(home, pw, {}, async (o) => { installCalls.push(o); return { ok: true, code: 0, log: '' } })
  await assert.rejects(() => engine.navigate({ url: 'https://a.example/' }), (e) => /浏览器启动失败/.test(String(e.message)))
  assert.equal(installCalls.length, 1, '每引擎只自动装一次')
  await engine.close()
})
