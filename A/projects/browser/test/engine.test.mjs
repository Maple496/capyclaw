/**
 * 引擎纯函数单测：配置解析 + URL 安全校验（不拉起浏览器）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { assertSafeUrl, resolveEngineConfig, ENGINE_CONFIG_DEFAULTS, parseSnapshotEntries, loginRedirectNote, readUaCache, writeUaCache, challengeNote, challengeProbe, dshAuthWallNote } from '../src/mcp/engine.mjs'

/* ---- 快照回传格式 ---- */

test('parseSnapshotEntries: 解析页内压平的 entries 字符串（快了 20 倍的回传形状）', () => {
  const raw = {
    entriesPacked: [
      'e1\u0001button\u0001提交\u0001body > form > button:nth-of-type(1)',
      'e2\u0001textbox\u0001邮箱\u0001body > form > input',
    ].join('\u0002'),
    total: 2,
  }
  assert.deepEqual(parseSnapshotEntries(raw), [
    { ref: 'e1', role: 'button', name: '提交', css: 'body > form > button:nth-of-type(1)' },
    { ref: 'e2', role: 'textbox', name: '邮箱', css: 'body > form > input' },
  ])
})

test('parseSnapshotEntries: 空页 / 旧形状（entries 数组）/ 缺字段都兜住', () => {
  assert.deepEqual(parseSnapshotEntries({ entriesPacked: '', total: 0 }), [])
  assert.deepEqual(parseSnapshotEntries({ entries: [{ ref: 'e1', role: 'link', name: 'a', css: '#a' }] }),
    [{ ref: 'e1', role: 'link', name: 'a', css: '#a' }], '测试里的假页面仍按数组回传')
  assert.deepEqual(parseSnapshotEntries({ entriesPacked: 'e1\u0001link\u0001x' }), [], '缺 css 的条目丢弃，避免拿坏选择器去点')
  assert.deepEqual(parseSnapshotEntries(null), [])
})

/* ---- resolveEngineConfig ---- */

test('resolveEngineConfig: 默认值（无环境变量、无覆盖）', () => {
  const cfg = resolveEngineConfig({}, {})
  assert.equal(cfg.headless, false, '默认有头可见')
  assert.equal(cfg.allowEvaluate, false, 'evaluate 默认关闭')
  assert.equal(cfg.navigationTimeoutMs, 30000)
  assert.equal(cfg.maxSnapshotChars, 40000)
  assert.equal(cfg.viewportWidth, 1280)
})

test('resolveEngineConfig: 环境变量解析（布尔/数字/字符串）', () => {
  const cfg = resolveEngineConfig({
    DSH_BROWSER_HEADLESS: 'true',
    DSH_BROWSER_ALLOW_EVALUATE: '1',
    DSH_BROWSER_CHANNEL: 'msedge',
    DSH_BROWSER_NAV_TIMEOUT_MS: '8000',
    DSH_BROWSER_MAX_SNAPSHOT_CHARS: '2000',
    DSH_BROWSER_VIEWPORT_W: '1000',
  }, {})
  assert.equal(cfg.headless, true)
  assert.equal(cfg.allowEvaluate, true)
  assert.equal(cfg.channel, 'msedge')
  assert.equal(cfg.navigationTimeoutMs, 8000)
  assert.equal(cfg.maxSnapshotChars, 2000)
  assert.equal(cfg.viewportWidth, 1000)
})

test('resolveEngineConfig: 非法数字回退默认，显式覆盖优先于环境变量', () => {
  const cfg = resolveEngineConfig(
    { DSH_BROWSER_NAV_TIMEOUT_MS: 'not-a-number', DSH_BROWSER_HEADLESS: 'true' },
    { headless: false },
  )
  assert.equal(cfg.navigationTimeoutMs, ENGINE_CONFIG_DEFAULTS.navigationTimeoutMs)
  assert.equal(cfg.headless, false, '显式覆盖击败环境变量')
})

test('resolveEngineConfig: 空字符串环境变量被忽略', () => {
  const cfg = resolveEngineConfig({ DSH_BROWSER_CHANNEL: '' }, {})
  assert.equal(cfg.channel, '')
})

/* ---- 资源回收 / 标签恢复配置 ---- */

test('resolveEngineConfig: 回收/恢复默认值', () => {
  const cfg = resolveEngineConfig({}, {})
  assert.equal(cfg.idleTimeoutMs, 1800000, '默认空闲 30 分钟回收')
  assert.equal(cfg.maxRunningEngines, 6, '默认最多 6 个浏览器进程')
  assert.equal(cfg.reapIntervalMs, 30000, '默认 30s 巡检')
  assert.equal(cfg.restoreTabs, true, '默认重启恢复标签页')
  assert.equal(cfg.reapOrphans, true, '默认开启孤儿进程兜底')
})

test('resolveEngineConfig: 回收/恢复环境变量解析', () => {
  const cfg = resolveEngineConfig({
    DSH_BROWSER_IDLE_TIMEOUT_MS: '60000',
    DSH_BROWSER_MAX_ENGINES: '3',
    DSH_BROWSER_REAP_INTERVAL_MS: '5000',
    DSH_BROWSER_RESTORE_TABS: 'false',
    DSH_BROWSER_REAP_ORPHANS: 'false',
  }, {})
  assert.equal(cfg.idleTimeoutMs, 60000)
  assert.equal(cfg.maxRunningEngines, 3)
  assert.equal(cfg.reapIntervalMs, 5000)
  assert.equal(cfg.restoreTabs, false)
  assert.equal(cfg.reapOrphans, false)
})

test('resolveEngineConfig: idleTimeoutMs / maxRunningEngines 允许 0（禁用/不限）', () => {
  const cfg = resolveEngineConfig({
    DSH_BROWSER_IDLE_TIMEOUT_MS: '0',
    DSH_BROWSER_MAX_ENGINES: '0',
  }, {})
  assert.equal(cfg.idleTimeoutMs, 0, '0 = 禁用空闲回收')
  assert.equal(cfg.maxRunningEngines, 0, '0 = 不限进程数')
})

test('resolveEngineConfig: 其余数字字段仍拒绝 0（巡检周期/超时）', () => {
  const cfg = resolveEngineConfig({
    DSH_BROWSER_REAP_INTERVAL_MS: '0',
    DSH_BROWSER_NAV_TIMEOUT_MS: '0',
  }, {})
  assert.equal(cfg.reapIntervalMs, ENGINE_CONFIG_DEFAULTS.reapIntervalMs, '0 巡检周期无意义→回退默认')
  assert.equal(cfg.navigationTimeoutMs, ENGINE_CONFIG_DEFAULTS.navigationTimeoutMs, '0 超时无意义→回退默认')
})

test('resolveEngineConfig: 回收配置显式覆盖优先于环境变量', () => {
  const cfg = resolveEngineConfig(
    { DSH_BROWSER_IDLE_TIMEOUT_MS: '60000', DSH_BROWSER_MAX_ENGINES: '3' },
    { idleTimeoutMs: 0, maxRunningEngines: 10 },
  )
  assert.equal(cfg.idleTimeoutMs, 0)
  assert.equal(cfg.maxRunningEngines, 10)
})

/* ---- assertSafeUrl ---- */

test('assertSafeUrl: http/https 放行（含本地回环）', () => {
  assert.equal(assertSafeUrl('https://example.com/path?q=1'), 'https://example.com/path?q=1')
  assert.equal(assertSafeUrl('http://127.0.0.1:39315/demo/form.html'), 'http://127.0.0.1:39315/demo/form.html')
})

test('assertSafeUrl: 非 http(s) 协议拒绝', () => {
  for (const url of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com/']) {
    assert.throws(() => assertSafeUrl(url), (error) => {
      assert.equal(error.code, 'URL_SCHEME_DENIED', `${url} 错误码`)
      return true
    }, `${url} 应被拒绝`)
  }
})

test('assertSafeUrl: URL 内嵌凭据拒绝', () => {
  assert.throws(() => assertSafeUrl('https://alice:secret@example.com/'), (error) => {
    assert.equal(error.code, 'URL_CREDENTIALS_DENIED')
    assert.ok(error.hint.includes('browser_fill'))
    return true
  })
})

test('assertSafeUrl: 非法 URL 报 URL_INVALID', () => {
  assert.throws(() => assertSafeUrl('not a url at all'), (error) => {
    assert.equal(error.code, 'URL_INVALID')
    return true
  })
})

/* ---- 人机验证：只识别 + 提示人工，不破解 ---- */

test('challengeNote: 空类型无提示；有类型提示人工+持久化+不破解', () => {
  assert.equal(challengeNote(''), '')
  assert.equal(challengeNote(null), '')
  const note = challengeNote('slider')
  assert.ok(note.includes('slider'))
  assert.ok(note.includes('人工'))
  assert.ok(note.includes('不自动破解'))
})

test('dshAuthWallNote: 401 纯文本鉴权页识别；正常文本不误报', () => {
  const wall = dshAuthWallNote('dsh web authentication required; reopen the URL printed by dsh web.')
  assert.ok(wall.includes('401'))
  assert.ok(wall.includes('宿主浏览器'))
  assert.ok(wall.includes('不要重试'))
  /* 大小写不敏感（纯文本页文案固定，但匹配留余量） */
  assert.equal(dshAuthWallNote('DSH WEB AUTHENTICATION REQUIRED'), wall)
  assert.equal(dshAuthWallNote(''), '')
  assert.equal(dshAuthWallNote(null), '')
  assert.equal(dshAuthWallNote('正常网页内容，登录 注册 首页'), '')
})

test('challengeProbe: 无 DOM 返回空；命中滑块容器返回 slider', () => {
  assert.equal(challengeProbe(), '')
  globalThis.document = { querySelector: (s) => (s.includes('#nc_1_wrapper') ? {} : null) }
  try {
    assert.equal(challengeProbe(), 'slider')
  } finally {
    delete globalThis.document
  }
  globalThis.document = { querySelector: (s) => (s.includes('geetest_panel') ? {} : null) }
  try {
    assert.equal(challengeProbe(), 'geetest')
  } finally {
    delete globalThis.document
  }
})

/* ---- 礼貌调度配置 ---- */

test('polite 调度：默认开启 + env 解析 + 0 特判（间隔/并发/速率可各自禁用）', () => {
  const d = resolveEngineConfig({})
  assert.equal(d.polite, true)
  assert.equal(d.navGapMs, 900)
  assert.equal(d.navGapJitterMs, 400)
  assert.equal(d.maxConcurrentNav, 2)
  assert.equal(d.actionRate, 8)
  assert.equal(d.backoffBaseMs, 4000)
  assert.equal(d.backoffMaxMs, 60000)
  const e = resolveEngineConfig({
    DSH_BROWSER_POLITE: 'false',
    DSH_BROWSER_NAV_GAP_MS: '0',
    DSH_BROWSER_ACTION_RATE: '0',
    DSH_BROWSER_MAX_CONCURRENT_NAV: '0',
    DSH_BROWSER_BACKOFF_MAX_MS: '120000',
  })
  assert.equal(e.polite, false)
  assert.equal(e.navGapMs, 0)
  assert.equal(e.actionRate, 0)
  assert.equal(e.maxConcurrentNav, 0)
  assert.equal(e.backoffMaxMs, 120000)
  /* 其余数字字段仍拒 0（如 navGapJitterMs=0 允许? jitter 0 有意义=无抖动，但不在 ZERO_OK 里→拒） */
  const j = resolveEngineConfig({ DSH_BROWSER_NAV_GAP_JITTER_MS: '0' })
  assert.equal(j.navGapJitterMs, 400)   /* 0 被拒，落默认 */
})
