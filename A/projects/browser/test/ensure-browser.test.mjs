/**
 * 跨平台内核兜底单测（ensure-browser.mjs）：缺内核判据 + CLI 定位 + 安装进程 + 并发去重。
 * 全部注入假 spawn/require，不真下载浏览器。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { EventEmitter } from 'node:events'

import { isMissingBrowserError, resolvePlaywrightCli, installChromium, ensureBrowserInstalled, _resetInflight } from '../src/mcp/ensure-browser.mjs'

/* ---- isMissingBrowserError ---- */

test('isMissingBrowserError: 认出 Playwright 缺内核的各种文案', () => {
  assert.equal(isMissingBrowserError("browserType.launchPersistentContext: Executable doesn't exist at /Users/x/Library/Caches/ms-playwright/chromium-1234/chrome-mac/Chromium.app/Contents/MacOS/Chromium"), true)
  assert.equal(isMissingBrowserError('Please run the following command to download new browsers: npx playwright install'), true)
  assert.equal(isMissingBrowserError('chromium: npx playwright install chromium'), true)
  assert.equal(isMissingBrowserError("browserType.launchPersistentContext: Chromium distribution 'chrome' is not found at /Applications/Google Chrome.app"), true)
  assert.equal(isMissingBrowserError('channel:msedge: Chromium distribution \'msedge\' is not found'), true)
})

test('isMissingBrowserError: 不误判撞锁/超时/网络/普通错误', () => {
  assert.equal(isMissingBrowserError('Failed to create a ProcessSingleton for your profile directory'), false)
  assert.equal(isMissingBrowserError('浏览器启动 超时'), false)
  assert.equal(isMissingBrowserError('net::ERR_NAME_NOT_RESOLVED'), false)
  assert.equal(isMissingBrowserError(''), false)
  assert.equal(isMissingBrowserError(null), false)
})

/* ---- resolvePlaywrightCli ---- */

test('resolvePlaywrightCli: 优先 cli.js，退回 package.json 同目录', () => {
  const requireFn = { resolve: (spec) => {
    if (spec === 'playwright/cli.js') return '/repo/node_modules/playwright/cli.js'
    throw new Error('not found')
  } }
  assert.equal(resolvePlaywrightCli({ requireFn }), '/repo/node_modules/playwright/cli.js')

  const requireFn2 = { resolve: (spec) => {
    if (spec === 'playwright/cli.js') throw new Error('no exports')
    if (spec === 'playwright/package.json') return '/repo/node_modules/playwright/package.json'
    throw new Error('not found')
  } }
  assert.equal(resolvePlaywrightCli({ requireFn: requireFn2 }), path.join('/repo/node_modules/playwright', 'cli.js'))
})

test('resolvePlaywrightCli: patchright 优先、回落 playwright；都没有返回空', () => {
  const requireFn = { resolve: (spec) => {
    if (spec === 'patchright/cli.js') return '/repo/node_modules/patchright/cli.js'
    throw new Error('not found')
  } }
  assert.equal(resolvePlaywrightCli({ driver: 'patchright', requireFn }), '/repo/node_modules/patchright/cli.js')

  const fallback = { resolve: (spec) => {
    if (spec === 'playwright/cli.js') return '/repo/node_modules/playwright/cli.js'
    throw new Error('not found')
  } }
  assert.equal(resolvePlaywrightCli({ driver: 'patchright', requireFn: fallback }), '/repo/node_modules/playwright/cli.js')
  assert.equal(resolvePlaywrightCli({ requireFn: { resolve: () => { throw new Error('x') } } }), '')
  assert.equal(resolvePlaywrightCli({}), '')
})

/* ---- installChromium（假 spawn）---- */

function fakeSpawn({ code = 0, stderr = '', hang = false, throwError = null } = {}) {
  const calls = []
  const spawnFn = (nodePath, args) => {
    calls.push({ nodePath, args })
    if (throwError) throw throwError
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.killed = false
    child.kill = () => { child.killed = true; if (hang) child.emit('close', null) }
    if (!hang) {
      queueMicrotask(() => {
        if (stderr) child.stderr.emit('data', stderr)
        child.emit('close', code)
      })
    }
    return child
  }
  return { spawnFn, calls }
}

test('installChromium: 用宿主 node 跑 cli.js install chromium，退出码 0 = 成功', async () => {
  const { spawnFn, calls } = fakeSpawn({ code: 0, stderr: 'Downloading Chromium...\n' })
  const res = await installChromium({ cliPath: '/repo/node_modules/playwright/cli.js', nodePath: '/usr/bin/node', spawnFn })
  assert.equal(res.ok, true)
  assert.equal(res.code, 0)
  assert.match(res.log, /Downloading Chromium/)
  assert.deepEqual(calls[0].args, ['/repo/node_modules/playwright/cli.js', 'install', 'chromium'])
  assert.equal(calls[0].nodePath, '/usr/bin/node')
})

test('installChromium: 非 0 退出码 = 失败；无 cliPath = 失败；spawn 抛错 = 失败', async () => {
  const fail = await installChromium({ cliPath: '/x/cli.js', spawnFn: fakeSpawn({ code: 1, stderr: 'boom' }).spawnFn })
  assert.equal(fail.ok, false)
  assert.equal(fail.code, 1)
  const noCli = await installChromium({ cliPath: '', spawnFn: fakeSpawn().spawnFn })
  assert.equal(noCli.ok, false)
  const throwSpawn = await installChromium({ cliPath: '/x/cli.js', spawnFn: fakeSpawn({ throwError: new Error('ENOENT') }).spawnFn })
  assert.equal(throwSpawn.ok, false)
  assert.match(throwSpawn.log, /ENOENT/)
})

test('installChromium: 超时强杀，timedOut=true 且 ok=false', async () => {
  const { spawnFn } = fakeSpawn({ hang: true })
  const res = await installChromium({ cliPath: '/x/cli.js', timeoutMs: 20, spawnFn })
  assert.equal(res.timedOut, true)
  assert.equal(res.ok, false)
})

/* ---- ensureBrowserInstalled 并发去重 ---- */

test('ensureBrowserInstalled: 同 cliPath 并发共享一次下载', async () => {
  _resetInflight()
  let spawns = 0
  let release
  const gate = new Promise((r) => { release = r })
  const spawnFn = () => {
    spawns += 1
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    gate.then(() => child.emit('close', 0))
    return child
  }
  const p1 = ensureBrowserInstalled({ cliPath: '/x/cli.js', spawnFn })
  const p2 = ensureBrowserInstalled({ cliPath: '/x/cli.js', spawnFn })
  assert.equal(p1, p2, '并发返回同一个 promise')
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(spawns, 1, '只 spawn 一次')
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  _resetInflight()
})
