/**
 * 界面行的推导规则（`index.js` 的 `sameOriginPath` / `workbenchPath` / `surfaceRows`）。
 *
 * 背景：台账里记的是「上次被操作时」的地址，工作台重启会换号；统一入口上线后
 * 工作台一律挂在宿主源下 `/capyclaw/<名字>/`。所以这里钉住三条：
 *   ① 台账只用来认出「用过哪些工作台」，地址重新算成同源相对路径；
 *   ② 探不通的候选直接丢掉（不画点不开的窗口）；
 *   ③ 探活结果有缓存，`/state` 1.5s 轮询不会每次都真打过去。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const home = mkdtempSync(path.join(tmpdir(), 'portal-hud-surfaces-'))
process.env.DSH_HOME = home

const { apply, __hudInternals } = await import('../index.js')

const origin = 'http://127.0.0.1:10170'
const routes = []
apply({
  webServer: {
    getOrigin: () => origin,
    register(route) {
      routes.push(route)
      return () => {}
    },
  },
  effect(fn) { fn() },
})

const { sameOriginPath, workbenchPath, surfaceRows, sessionRows, setProbe, resetCache } = __hudInternals

function writeLedger(ports) {
  writeFileSync(path.join(home, 'portal-ledger.json'), JSON.stringify({
    version: 1,
    updatedAt: '2026-11-12T01:04:12.811Z',
    total: 20,
    ports,
  }), 'utf8')
  resetCache()
}

test('同源地址收敛成相对路径，不同源一律空串', () => {
  assert.equal(sameOriginPath('http://127.0.0.1:10170/capyclaw/ppt'), '/capyclaw/ppt/')
  assert.equal(sameOriginPath('http://127.0.0.1:10170/capyclaw/ppt/'), '/capyclaw/ppt/')
  assert.equal(sameOriginPath('/capyclaw/canvas'), '/capyclaw/canvas/')
  assert.equal(sameOriginPath('http://127.0.0.1:26743/'), '', '别的端口不是同源')
  assert.equal(sameOriginPath('https://evil.example/capyclaw/ppt/'), '')
  assert.equal(sameOriginPath(''), '')
})

test('工作台路径：同源直接用，异源按 id 推 /capyclaw/<名字>/', () => {
  assert.equal(workbenchPath({ id: 'ppt-workbench', url: 'http://127.0.0.1:10170/capyclaw/ppt/' }), '/capyclaw/ppt/')
  assert.equal(workbenchPath({ id: 'canvas-workbench', url: 'http://127.0.0.1:26743/' }), '/capyclaw/canvas/')
  assert.equal(workbenchPath({ id: 'browser-workbench', url: '' }), '/capyclaw/browser/')
  assert.equal(workbenchPath({ id: 'inline-html', url: '' }), '/capyclaw/inline-html/')
  assert.equal(workbenchPath({ id: '', url: '' }), '', '推不出名字就不显示')
  assert.equal(workbenchPath(null), '')
})

test('探不通的工作台直接不出现，行里只有相对路径', async () => {
  writeLedger([
    { id: 'ppt-workbench', title: 'PPT 工作台', url: 'http://127.0.0.1:13209/', lastAt: '2026-11-12T00:30:21.594Z' },
    { id: 'browser-workbench', title: '浏览器工作台', url: 'http://127.0.0.1:21201/', lastAt: '2026-11-12T01:04:12.811Z' },
    { id: 'canvas-workbench', title: 'Canvas 工作台', url: 'http://127.0.0.1:26743/', lastAt: '2026-11-11T23:42:53.517Z' },
  ])
  const alive = new Set(['/capyclaw/ppt/', '/capyclaw/canvas/'])
  setProbe(async (target) => alive.has(target))

  const rows = await surfaceRows()
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((one) => one.path), ['/capyclaw/ppt/', '/capyclaw/canvas/'])
  for (const one of rows) {
    assert.equal(one.port, undefined)
    assert.equal(one.url, undefined, '行里不给地址，客户端只用 path')
  }
  assert.equal(rows[0].title, 'PPT 工作台')
})

test('探活结果有缓存：轮询不会每次都真打过去', async () => {
  let calls = 0
  setProbe(async () => { calls += 1; return true })
  await surfaceRows()
  await surfaceRows()
  await surfaceRows()
  assert.equal(calls, 3, '三条候选只探一轮，第二轮起走缓存')
})

test('会话行按 updatedAt 倒序，最新的标 current', () => {
  writeFileSync(path.join(home, 'gateway.json'), JSON.stringify({
    version: 1,
    entries: {
      'session-aaaaaaaa-1111-2222-3333-444444444444': { label: '早的', updatedAt: '2026-11-01T00:00:00.000Z', items: {} },
      'session-bbbbbbbb-1111-2222-3333-444444444444': {
        label: '晚的',
        updatedAt: '2026-11-12T00:00:00.000Z',
        items: { 'f/a b.html': { kind: 'static', label: '带空格的产物' } },
      },
    },
  }), 'utf8')

  const rows = sessionRows()
  assert.equal(rows.length, 2)
  assert.equal(rows[0].sessionShort, 'bbbbbbbb')
  assert.equal(rows[0].current, true)
  assert.equal(rows[1].current, false)
  assert.equal(rows[0].pageUrl, '/s/session-bbbbbbbb-1111-2222-3333-444444444444/')
  assert.equal(rows[0].items[0].url, '/s/session-bbbbbbbb-1111-2222-3333-444444444444/f/a%20b.html', '路径段要编码')
  assert.equal(rows[0].itemCount, 1)
})

test('网关文件缺失或坏掉时返回空会话，不抛错', () => {
  writeFileSync(path.join(home, 'gateway.json'), '{broken', 'utf8')
  assert.deepEqual(sessionRows(), [])
})

test.after(() => {
  setProbe(null)
  rmSync(home, { recursive: true, force: true })
})
