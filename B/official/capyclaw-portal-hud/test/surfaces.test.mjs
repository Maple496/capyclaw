/**
 * 界面行的推导规则（`index.js` 的 `sameOriginPath` / `mountToPath` / `readRegistration` / `surfaceRows`）。
 *
 * 背景：主窗口呈现必须「按当前注册」——注册了 pptist 才摆 pptist，注册 canvas/excel
 * 摆对应工作台，一个都没注册（没挂载）就露宿主背景板。候选优先注册表（profile 的
 * `dsh.profile.bundles` + 套件 `dsh-suite.json` 里带 `config.mountPath` 的行），
 * 读不到注册（桌面进程未必带 DSH_PROFILE）用同源台账补候选；成员资格最终由探活
 * （此刻真挂载在本进程）裁决，类型无关。这里钉住：
 *   ① 成员资格 = 探活：没挂载的候选（哪怕台账有、哪怕注册了）不出现；没活的 → 空（露背景）；
 *   ② 地址统一收敛成宿主源下的同源相对路径（`mountToPath`）；
 *   ③ 注册表读不到时同源台账兜底候选（DSH_PROFILE 缺席的桌面进程）；
 *   ④ 探活结果有缓存，`/state` 1.5s 轮询不会每次都真打过去。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { writeProfile, suiteRows } from './_profile.mjs'

const home = mkdtempSync(path.join(tmpdir(), 'portal-hud-surfaces-'))
process.env.DSH_HOME = home
process.env.DSH_PROFILE = 'test'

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

const {
  sameOriginPath, mountToPath, readRegistration,
  surfaceRows, setProbe, setDescribe, resetCache,
} = __hudInternals

/* 自描述探活注入成「无桥」，避免测试真打网络；桥子路径的拼装另有 routes 测试真探。 */
setDescribe(async () => null)

/* 历史台账：只作装饰（补标题/lastAt），不决定成员资格。 */
function writeLedger(ports) {
  writeFileSync(path.join(home, 'portal-ledger.json'), JSON.stringify({
    version: 1,
    updatedAt: '2026-11-12T01:04:12.811Z',
    total: 20,
    ports,
  }), 'utf8')
  resetCache()
}

/* 当前注册：写 profile 的 bundles + 各套件 dsh-suite.json。 */
function writeRegistration(bundles, suites) {
  writeProfile(home, 'test', bundles, suites)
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

test('mountToPath：相对挂载补首尾斜杠，绝对 URL 只认同源', () => {
  assert.equal(mountToPath('/capyclaw/ppt'), '/capyclaw/ppt/')
  assert.equal(mountToPath('/capyclaw/ppt/'), '/capyclaw/ppt/')
  assert.equal(mountToPath('capyclaw/canvas'), '/capyclaw/canvas/')
  assert.equal(mountToPath('http://127.0.0.1:10170/capyclaw/ppt'), '/capyclaw/ppt/')
  assert.equal(mountToPath('http://127.0.0.1:26743/'), '', '异源绝对地址不收')
  assert.equal(mountToPath(''), '')
})

test('readRegistration：只认带 mountPath 的注册行，类型无关', () => {
  writeRegistration(
    ['@capyclaw/ppt-suite', '@capyclaw/canvas-suite', '@capyclaw/work-store'],
    {
      '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
      '@capyclaw/canvas-suite': suiteRows('canvas-workbench', '/capyclaw/canvas'),
      /* work-store 没有带 mountPath 的行 → 不是工作台，不该出现。 */
      '@capyclaw/work-store': [{ id: 'work-store', name: '@capyclaw/work-store', config: {} }],
    },
  )
  const rows = readRegistration()
  assert.deepEqual(rows.map((one) => one.path), ['/capyclaw/ppt/', '/capyclaw/canvas/'])
  assert.deepEqual(rows.map((one) => one.id), ['ppt-workbench', 'canvas-workbench'])
})

test('成员资格=此刻挂载：同源台账候选没挂载也不出现', async () => {
  /* 台账记了 ppt + browser + canvas（同源历史），本 profile 只注册 ppt；
   * 探活只认 ppt → browser/canvas 哪怕在台账里也不出现。 */
  writeLedger([
    { id: 'ppt-workbench', title: 'PPT 工作台', url: `${origin}/capyclaw/ppt/`, lastAt: '2026-11-12T02:00:00.000Z' },
    { id: 'browser-workbench', title: '浏览器工作台', url: `${origin}/capyclaw/browser/`, lastAt: '2026-11-12T01:00:00.000Z' },
    { id: 'canvas-workbench', title: 'Canvas 工作台', url: `${origin}/capyclaw/canvas/`, lastAt: '2026-11-12T00:00:00.000Z' },
  ])
  writeRegistration(['@capyclaw/ppt-suite'], { '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt') })
  setProbe(async (target) => target === '/capyclaw/ppt/')

  const rows = await surfaceRows()
  assert.deepEqual(rows.map((one) => one.path), ['/capyclaw/ppt/'])
})

test('DSH_PROFILE 缺席：注册表读不到，同源台账兜底候选（桌面进程场景）', async () => {
  writeLedger([
    /* 端口是记录时的旧端口（重启换端口后过期）→ 靠 id 推挂载路径，探活裁决。 */
    { id: 'ppt-workbench', title: 'PPT 工作台', url: 'http://127.0.0.1:10691/capyclaw/ppt/', lastAt: '2026-11-12T02:00:00.000Z' },
    { id: 'canvas-workbench', title: 'Canvas 工作台', url: 'http://127.0.0.1:26743/', lastAt: '2026-11-12T00:00:00.000Z' },
  ])
  const saved = process.env.DSH_PROFILE
  process.env.DSH_PROFILE = '' /* 桌面 app 进程不带 profile 环境变量 */
  resetCache()
  setProbe(async (target) => target === '/capyclaw/ppt/') /* 只有 ppt 真挂载 */
  try {
    assert.deepEqual(readRegistration(), [], '没 profile 读不到注册')
    const rows = await surfaceRows()
    assert.deepEqual(rows.map((one) => one.path), ['/capyclaw/ppt/'], '台账兜底+探活裁决')
    assert.equal(rows[0].title, 'PPT 工作台')
  } finally {
    process.env.DSH_PROFILE = saved
    resetCache()
  }
})

test('注册多个工作台都呈现，类型无关（ppt/canvas/excel 同一条路）', async () => {
  writeRegistration(
    ['@capyclaw/ppt-suite', '@capyclaw/canvas-suite', '@capyclaw/excel-suite'],
    {
      '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
      '@capyclaw/canvas-suite': suiteRows('canvas-workbench', '/capyclaw/canvas'),
      '@capyclaw/excel-suite': suiteRows('excel-workbench', '/capyclaw/excel'),
    },
  )
  setProbe(async () => true)
  const rows = await surfaceRows()
  assert.equal(rows.length, 3)
  assert.deepEqual(rows.map((one) => one.path).sort(), ['/capyclaw/canvas/', '/capyclaw/excel/', '/capyclaw/ppt/'])
})

test('一个都没注册、也没挂载：surfaces 为空（主区露宿主背景板）', async () => {
  writeLedger([]) /* 无历史候选 */
  writeRegistration([], {}) /* 也没注册任何套件 */
  setProbe(async () => true)
  assert.deepEqual(await surfaceRows(), [])
})

test('探不通的注册工作台直接不出现，行里只有相对路径', async () => {
  writeLedger([
    { id: 'ppt-workbench', title: 'PPT 工作台', url: 'http://127.0.0.1:13209/', lastAt: '2026-11-12T02:00:00.000Z' },
    { id: 'browser-workbench', title: '浏览器工作台', url: 'http://127.0.0.1:21201/', lastAt: '2026-11-12T00:00:00.000Z' },
    { id: 'canvas-workbench', title: 'Canvas 工作台', url: 'http://127.0.0.1:26743/', lastAt: '2026-11-12T01:00:00.000Z' },
  ])
  writeRegistration(
    ['@capyclaw/ppt-suite', '@capyclaw/browser-suite', '@capyclaw/canvas-suite'],
    {
      '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
      '@capyclaw/browser-suite': suiteRows('browser-workbench', '/capyclaw/browser'),
      '@capyclaw/canvas-suite': suiteRows('canvas-workbench', '/capyclaw/canvas'),
    },
  )
  const alive = new Set(['/capyclaw/ppt/', '/capyclaw/canvas/'])
  setProbe(async (target) => alive.has(target))

  const rows = await surfaceRows()
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((one) => one.path), ['/capyclaw/ppt/', '/capyclaw/canvas/'])
  for (const one of rows) {
    assert.equal(one.port, undefined)
    assert.equal(one.url, undefined, '行里不给地址，客户端只用 path')
  }
  assert.equal(rows[0].title, 'PPT 工作台', '标题从台账补')
})

test('探活结果有缓存：轮询不会每次都真打过去', async () => {
  writeRegistration(
    ['@capyclaw/ppt-suite', '@capyclaw/browser-suite', '@capyclaw/canvas-suite'],
    {
      '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
      '@capyclaw/browser-suite': suiteRows('browser-workbench', '/capyclaw/browser'),
      '@capyclaw/canvas-suite': suiteRows('canvas-workbench', '/capyclaw/canvas'),
    },
  )
  let calls = 0
  setProbe(async () => { calls += 1; return true })
  await surfaceRows()
  await surfaceRows()
  await surfaceRows()
  assert.equal(calls, 3, '三条候选只探一轮，第二轮起走缓存')
})

test.after(() => {
  setProbe(null)
  setDescribe(null)
  rmSync(home, { recursive: true, force: true })
})
