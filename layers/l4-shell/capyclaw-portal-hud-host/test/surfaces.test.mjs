/**
 * 界面行的推导规则（`index.js` 的 `sameOriginPath` / `mountToPath` / `readRegistration` / `surfaceRows`）。
 *
 * 背景：主窗口呈现必须「按当前挂载」——候选取「tool-host 注册表 ∪ profile manifest
 * （`dsh.profile.bundles` + 套件 `dsh-suite.json` 带 `config.mountPath` 的行）∪ 同源台账」
 * 并集（混装世代/热重载下注册表可能漏掉活着的老工作台，不能只认它）；成员资格最终由
 * 探活（此刻真挂载在本进程）裁决，类型无关。这里钉住：
 *   ① 成员资格 = 探活：没挂载的候选（哪怕台账有、哪怕注册了）不出现；没活的 → 空（露背景）；
 *   ② 地址统一收敛成宿主源下的同源相对路径（`mountToPath`）；
 *   ③ 注册表在场时 manifest/台账里活着的也上墙（并集，不短路）；读不到注册时台账兜底；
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

const { __hudInternals } = await import('../index.js')

const origin = 'http://127.0.0.1:10170'
/* 只测选择行/内容闸逻辑：origin 直接绑，服务面留空（getService 对空 ctx 返回 undefined）。 */
__hudInternals.bindOrigin(() => origin)
__hudInternals.activate({})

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
    ['@capyclaw/ppt-suite', '@capyclaw/canvas-suite', '@capyclaw/plain-bundle'],
    {
      '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
      '@capyclaw/canvas-suite': suiteRows('canvas-workbench', '/capyclaw/canvas'),
      /* 不带 mountPath 的 bundle 行 → 不是工作台，不该出现。 */
      '@capyclaw/plain-bundle': [{ id: 'plain-bundle', name: '@capyclaw/plain-bundle', config: {} }],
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

test('readRegistration：bundle 形态 framework.json 的行同样算注册（内置应用商店走这条路）', () => {
  /* 2026-12-17 回归：商店并入 @capyclaw/framework 后没有 dsh-suite.json，只有拼装器写的
   * framework.json rows[]。portal-hud-host 若只读 dsh-suite.json，内置商店对主区不可见、
   * 空态没有 idleDefault 行 → 主区黑屏。 */
  writeProfile(home, 'test', ['@capyclaw/framework', '@capyclaw/ppt-suite'], {
    '@capyclaw/framework': [
      { id: 'capyclaw-workbench', name: '@capyclaw/capyclaw-workbench' },
      { id: 'app-store-workbench', name: '@capyclaw/app-store-workbench', config: { mountPath: '/capyclaw/store', idleDefault: true } },
    ],
    '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
  }, { '@capyclaw/framework': 'framework' })
  resetCache()
  const rows = readRegistration()
  assert.deepEqual(rows.map((one) => one.path), ['/capyclaw/store/', '/capyclaw/ppt/'], '两种形态都读，按 bundles 顺序')
  const store = rows.find((one) => one.id === 'app-store-workbench')
  assert.equal(store && store.idleDefault, true, 'framework.json 行的 config.idleDefault 读出 → 空态选择器由内置商店承担')
  assert.equal(rows.find((one) => one.id === 'ppt-workbench').idleDefault, false)
})

test('readRegistration：行清单改写后缓存失效（framework.json 的文件戳也参与缓存键）', () => {
  writeProfile(home, 'test', ['@capyclaw/framework'], {
    '@capyclaw/framework': [{ id: 'app-store-workbench', name: '@capyclaw/app-store-workbench', config: { mountPath: '/capyclaw/store', idleDefault: true } }],
  }, { '@capyclaw/framework': 'framework' })
  resetCache()
  assert.deepEqual(readRegistration().map((one) => one.path), ['/capyclaw/store/'])
  writeProfile(home, 'test', ['@capyclaw/framework'], {
    '@capyclaw/framework': [{ id: 'app-store-workbench', name: '@capyclaw/app-store-workbench', config: { mountPath: '/capyclaw/store2', idleDefault: true } }],
  }, { '@capyclaw/framework': 'framework' })
  /* 故意不 resetCache：只靠文件戳变化也要立即重读。 */
  assert.deepEqual(readRegistration().map((one) => one.path), ['/capyclaw/store2/'])
})

test('静态入口 404、挂载自描述 `__host__` 200：仍算挂着，照常上墙', async () => {
  /* 2026-12-11 的形状：工作台真挂在本进程（`__host__` 200，API/桥都活着），但静态 UI 路由
   * 这一拍读不到文件（404）。若成员资格只看静态入口，整面墙会被抽空、主区连入口都没有。
   * 规则：入口或自描述任一通 = 挂着。 */
  writeRegistration(['@capyclaw/ppt-suite'], { '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt') })
  setProbe(async (target) => String(target).startsWith('/capyclaw/ppt/') && String(target).endsWith('__host__'))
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

test('profileContext 服务在场：桌面宿主 env 无 DSH_PROFILE 仍读得到注册（根因修复）', async () => {
  /* 桌面宿主进程 env 不带 DSH_PROFILE（它只注入 shell 子进程），但 runProfile 进程内
   * 必提供 profileContext{name,dir}。profileDir 优先认服务 dir → readRegistration 读得到
   * manifest → 老工作台（rsp）经并集上墙，example 的 idleDefault 读出（空态选择器由它承担）。 */
  writeRegistration(
    ['@capyclaw/rsp-suite', '@capyclaw/example-suite'],
    {
      '@capyclaw/rsp-suite': suiteRows('rsp-workbench', '/capyclaw/rsp'),
      '@capyclaw/example-suite': [{ id: 'example-workbench', name: '@capyclaw/example-workbench', config: { mountPath: '/capyclaw/example', idleDefault: true } }],
    },
  )
  writeLedger([])
  const { setProfileContext, setToolHost } = __hudInternals
  const saved = process.env.DSH_PROFILE
  process.env.DSH_PROFILE = '' /* 桌面宿主 env 无 profile 变量 */
  setProfileContext({ name: 'test', dir: path.join(home, 'profiles', 'test') })
  setToolHost({ listSurfaces: () => [{ id: 'ppt-workbench', title: 'PPT 工作台', path: '/capyclaw/ppt/', suite: 'ppt', lastAt: '' }] })
  const alive = new Set(['/capyclaw/ppt/', '/capyclaw/rsp/', '/capyclaw/example/'])
  setProbe(async (target) => alive.has(target))
  resetCache()
  try {
    const reg = readRegistration()
    assert.deepEqual(reg.map((one) => one.path).sort(), ['/capyclaw/example/', '/capyclaw/rsp/'], 'env 缺席也能经服务 dir 读到注册')
    const rows = await surfaceRows()
    assert.deepEqual(rows.map((one) => one.path).sort(), ['/capyclaw/example/', '/capyclaw/ppt/', '/capyclaw/rsp/'], '老工作台 rsp 经并集上墙')
    const wall = rows.find((one) => one.id === 'example-workbench')
    assert.equal(wall.idleDefault, true, 'manifest 的 idleDefault 读出 → 空态选择器由该套件承担')
  } finally {
    process.env.DSH_PROFILE = saved
    setProfileContext(null)
    setToolHost(null)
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

test('一个都没注册、也没挂载：surfaceRows 为空（/state 也不补行，空态由 idleDefault 套件提供）', async () => {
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

test('idleDefault 标记透传：空态选择器行带 idleDefault:true，普通工作台不带', async () => {
  writeRegistration(
    ['@capyclaw/ppt-suite', '@capyclaw/example-suite'],
    {
      '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
      /* 空态选择器（现为应用商店）：config.idleDefault=true，类型无关只认标记。 */
      '@capyclaw/example-suite': [{ id: 'example-workbench', name: '@capyclaw/example-workbench', config: { mountPath: '/capyclaw/example', idleDefault: true } }],
    },
  )
  setProbe(async () => true)
  const reg = readRegistration()
  const wallReg = reg.find((one) => one.id === 'example-workbench')
  assert.equal(wallReg.idleDefault, true, '注册行读出 idleDefault')
  const pptReg = reg.find((one) => one.id === 'ppt-workbench')
  assert.equal(pptReg.idleDefault, false, '普通工作台不带标记')

  const rows = await surfaceRows()
  const wall = rows.find((one) => one.id === 'example-workbench')
  assert.equal(wall.idleDefault, true, 'surfaceRows 透传 idleDefault')
  assert.equal(wall.slug, 'example', 'slug 仍是 id 去 -workbench')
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

test('空结果不长期缓存：启动早期探测为空，路由起来后 1s 内即可恢复', async () => {
  __hudInternals.setToolHost(null)
  writeLedger([])
  writeRegistration(['@capyclaw/ppt-suite'], { '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt') })
  setProbe(async () => false)
  assert.deepEqual(await surfaceRows(), [], '路由尚未挂载：探活为空')
  setProbe(async () => true)
  await new Promise((resolve) => setTimeout(resolve, 1050))
  const rows = await surfaceRows()
  assert.deepEqual(rows.map((one) => one.path), ['/capyclaw/ppt/'], '空缓存 1s 后重探，不把主区锁空 15s')
  resetCache()
})

test('部分就绪不长期缓存：锁定的工作台路由晚挂载，1s 后重探补入 surfaces', async () => {
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    __hudInternals.setToolHost(null)
    writeLedger([])
    writeRegistration(['@capyclaw/ppt-suite', '@capyclaw/browser-suite'], {
      '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
      '@capyclaw/browser-suite': suiteRows('browser-workbench', '/capyclaw/browser'),
    })
    let browserReady = false
    setProbe(async (target) => target.startsWith('/capyclaw/ppt/') || (browserReady && target.startsWith('/capyclaw/browser/')))
    let rows = await surfaceRows()
    assert.deepEqual(rows.map((one) => one.path), ['/capyclaw/ppt/'], '启动早期只有 ppt 路由已挂')
    browserReady = true
    now += 1050
    rows = await surfaceRows()
    assert.deepEqual(rows.map((one) => one.path).sort(), ['/capyclaw/browser/', '/capyclaw/ppt/'], '部分结果只缓存 1s，晚挂载的工作台下一拍补入')
  } finally {
    Date.now = realNow
    resetCache()
  }
})

test('并集：注册表在场时 manifest/台账里活着的也上墙（混装世代不丢工作台）', async () => {
  /* 注册表只有 capyclaw/conductor；manifest 注册了 ppt、台账记了 browser。
   * 并集+探活：四个都活着就都上墙，注册表不再是唯一成员来源。 */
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
    assert.deepEqual(rows.map((one) => one.path).sort(), ['/capyclaw/browser/', '/capyclaw/capyclaw/', '/capyclaw/conductor/', '/capyclaw/ppt/'])
    const capy = rows.find((one) => one.id === 'capyclaw-workbench')
    assert.equal(capy.title, 'CapyClaw 子会话工作台')
    assert.equal(capy.slug, 'capyclaw', 'claim 用的 slug 仍是 id 去 -workbench')
  } finally {
    setToolHost(null)
    resetCache()
  }
})

test('卸载即下墙：探活不通就下掉，台账有历史也不兜底', async () => {
  writeRegistration([], {}) /* 清掉上一测试的 manifest，隔离 */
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
    /* 卸载=不再挂载：入口与挂载自描述两个信号都不通。 */
    setProbe(async (target) => !String(target).startsWith('/capyclaw/conductor/'))
    resetCache()
    const rows = await surfaceRows()
    assert.deepEqual(rows.map((one) => one.path), ['/capyclaw/capyclaw/'], '台账里有 conductor 历史但探不通也不兜底')
  } finally {
    setToolHost(null)
    resetCache()
  }
})

test('toolHost 缺席（standalone/老宿主）：回退 manifest 派生，行为不变', async () => {
  const { setToolHost } = __hudInternals
  setToolHost(null)
  writeLedger([]) /* 清台账，隔离并集来源 */
  writeRegistration(['@capyclaw/ppt-suite'], { '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt') })
  setProbe(async () => true)
  const rows = await surfaceRows()
  assert.deepEqual(rows.map((one) => one.path), ['/capyclaw/ppt/'])
})

test('回归·只剩ppt：热重载后注册表只含重载过的套件，活着的老工作台经并集仍上墙', async () => {
  /* 复现线上：注册表只有 ppt（重载后重新登记），browser/rsp/example 是老构建不注册描述符、
   * 但挂载活着（manifest 有 mountPath）。并集+探活必须把它们都摆出来，而不是只剩 ppt。 */
  writeRegistration(
    ['@capyclaw/ppt-suite', '@capyclaw/browser-suite', '@capyclaw/rsp-suite', '@capyclaw/example-suite'],
    {
      '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
      '@capyclaw/browser-suite': suiteRows('browser-workbench', '/capyclaw/browser'),
      '@capyclaw/rsp-suite': suiteRows('rsp-workbench', '/capyclaw/rsp'),
      '@capyclaw/example-suite': [{ id: 'example-workbench', name: '@capyclaw/example-workbench', config: { mountPath: '/capyclaw/example', idleDefault: true } }],
    },
  )
  writeLedger([])
  const { setToolHost } = __hudInternals
  setToolHost({ listSurfaces: () => [{ id: 'ppt-workbench', title: 'PPT 工作台', path: '/capyclaw/ppt/', suite: 'ppt', lastAt: '' }] })
  const alive = new Set(['/capyclaw/ppt/', '/capyclaw/browser/', '/capyclaw/rsp/', '/capyclaw/example/'])
  setProbe(async (target) => alive.has(target))
  try {
    const rows = await surfaceRows()
    assert.deepEqual(rows.map((one) => one.path).sort(), ['/capyclaw/browser/', '/capyclaw/example/', '/capyclaw/ppt/', '/capyclaw/rsp/'])
    const wall = rows.find((one) => one.id === 'example-workbench')
    assert.equal(wall.idleDefault, true, 'manifest 的 idleDefault 跨源保留')
  } finally {
    setToolHost(null)
    resetCache()
  }
})

test.after(() => {
  setProbe(null)
  setDescribe(null)
  __hudInternals.setToolHost(null)
  __hudInternals.setProfileContext(null)
  rmSync(home, { recursive: true, force: true })
})
