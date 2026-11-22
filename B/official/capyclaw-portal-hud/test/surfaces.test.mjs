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

test('idleDefault 标记透传：展示墙行带 idleDefault:true，普通工作台不带', async () => {
  writeRegistration(
    ['@capyclaw/ppt-suite', '@capyclaw/wall-suite'],
    {
      '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
      /* 展示墙：config.idleDefault=true，类型无关只认标记。 */
      '@capyclaw/wall-suite': [{ id: 'wall-workbench', name: '@capyclaw/wall-workbench', config: { mountPath: '/capyclaw/wall', idleDefault: true } }],
    },
  )
  setProbe(async () => true)
  const reg = readRegistration()
  const wallReg = reg.find((one) => one.id === 'wall-workbench')
  assert.equal(wallReg.idleDefault, true, '注册行读出 idleDefault')
  const pptReg = reg.find((one) => one.id === 'ppt-workbench')
  assert.equal(pptReg.idleDefault, false, '普通工作台不带标记')

  const rows = await surfaceRows()
  const wall = rows.find((one) => one.id === 'wall-workbench')
  assert.equal(wall.idleDefault, true, 'surfaceRows 透传 idleDefault')
  assert.equal(wall.slug, 'wall', 'slug 仍是 id 去 -workbench')
  const ppt = rows.find((one) => one.id === 'ppt-workbench')
  assert.equal(ppt.idleDefault, false)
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

test('单一真源：toolHost 注册表在场时成员只认 surface 投影（manifest/台账不再决定成员）', async () => {
  /* manifest 注册了 ppt，台账记了 browser——但运行时注册表只有 capyclaw/conductor。
   * 墙必须只摆注册表里的：注册即上墙，没注册的哪怕 manifest 有、台账有也不出现。 */
  writeRegistration(['@capyclaw/ppt-suite'], { '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt') })
  writeLedger([
    { id: 'browser-workbench', title: '浏览器工作台', url: `${origin}/capyclaw/browser/`, lastAt: '2026-11-12T01:00:00.000Z' },
  ])
  const { setToolHost } = __hudInternals
  setToolHost({
    listSurfaces: () => [
      { id: 'capyclaw-workbench', title: 'CapyClaw 子会话工作台', path: '/capyclaw/capyclaw/', suite: 'capyclaw', lastAt: '' },
      { id: 'conductor-workbench', title: 'Conductor 编排工作台', path: '/capyclaw/conductor/', suite: 'conductor', lastAt: '' },
    ],
  })
  setProbe(async () => true)
  try {
    const rows = await surfaceRows()
    assert.deepEqual(rows.map((one) => one.path).sort(), ['/capyclaw/capyclaw/', '/capyclaw/conductor/'])
    const capy = rows.find((one) => one.id === 'capyclaw-workbench')
    assert.equal(capy.title, 'CapyClaw 子会话工作台')
    assert.equal(capy.slug, 'capyclaw', 'claim 用的 slug 仍是 id 去 -workbench')
  } finally {
    setToolHost(null)
    resetCache()
  }
})

test('单一真源：注册表里卸载一个能力面 → 墙上下掉；台账有历史也不兜底', async () => {
  writeLedger([
    { id: 'conductor-workbench', title: 'Conductor 编排工作台', url: `${origin}/capyclaw/conductor/`, lastAt: '2026-11-19T01:00:00.000Z' },
  ])
  const { setToolHost } = __hudInternals
  let surfaces = [
    { id: 'capyclaw-workbench', title: 'CapyClaw', path: '/capyclaw/capyclaw/', suite: 'capyclaw', lastAt: '' },
    { id: 'conductor-workbench', title: 'Conductor', path: '/capyclaw/conductor/', suite: 'conductor', lastAt: '' },
  ]
  setToolHost({ listSurfaces: () => surfaces })
  setProbe(async () => true)
  try {
    assert.equal((await surfaceRows()).length, 2)
    surfaces = surfaces.filter((one) => one.suite !== 'conductor') /* 模拟卸载/反注册 */
    resetCache()
    const rows = await surfaceRows()
    assert.deepEqual(rows.map((one) => one.path), ['/capyclaw/capyclaw/'], '台账里有 conductor 历史也不兜底')
  } finally {
    setToolHost(null)
    resetCache()
  }
})

test('toolHost 缺席（standalone/老宿主）：回退 manifest 派生，行为不变', async () => {
  const { setToolHost } = __hudInternals
  setToolHost(null)
  writeRegistration(['@capyclaw/ppt-suite'], { '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt') })
  setProbe(async () => true)
  const rows = await surfaceRows()
  assert.deepEqual(rows.map((one) => one.path), ['/capyclaw/ppt/'])
})

test.after(() => {
  setProbe(null)
  setDescribe(null)
  __hudInternals.setToolHost(null)
  rmSync(home, { recursive: true, force: true })
})
