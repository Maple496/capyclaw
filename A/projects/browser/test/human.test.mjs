import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mulberry32, gauss, randInt, clamp, minJerk,
  HUMAN_PROFILES, resolveHumanProfile,
  bezierPath, typingPlan, typoKeyFor, scrollPlan, stealthInitScript,
} from '../src/mcp/human.mjs'

test('mulberry32：同种子可复现、序列落在 [0,1)', () => {
  const a = mulberry32(42)
  const b = mulberry32(42)
  const c = mulberry32(43)
  const xs = Array.from({ length: 50 }, () => a())
  const ys = Array.from({ length: 50 }, () => b())
  assert.deepEqual(xs, ys)
  assert.notDeepEqual(xs, Array.from({ length: 50 }, () => c()))
  for (const x of xs) assert.ok(x >= 0 && x < 1)
})

test('gauss：截断在 ±3σ，且均值附近密集', () => {
  const rng = mulberry32(7)
  const samples = Array.from({ length: 2000 }, () => gauss(rng, 100, 20))
  for (const v of samples) assert.ok(v >= 40 - 1e-9 && v <= 160 + 1e-9, `越界: ${v}`)
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length
  assert.ok(Math.abs(mean - 100) < 3, `均值跑偏: ${mean}`)
})

test('randInt / clamp / minJerk：边界与单调性', () => {
  const rng = mulberry32(1)
  for (let i = 0; i < 200; i += 1) {
    const v = randInt(rng, 3, 5)
    assert.ok(v >= 3 && v <= 5 && Number.isInteger(v))
  }
  assert.equal(clamp(9, 0, 5), 5)
  assert.equal(clamp(-1, 0, 5), 0)
  assert.equal(minJerk(0), 0)
  assert.equal(minJerk(1), 1)
  let prev = -1
  for (let t = 0; t <= 1.0001; t += 0.05) {
    const v = minJerk(t)
    assert.ok(v >= prev - 1e-9, '最小急动度必须单调不减')
    prev = v
  }
})

test('resolveHumanProfile：off/none/未知', () => {
  assert.equal(resolveHumanProfile('off'), null)
  assert.equal(resolveHumanProfile('none'), null)
  assert.equal(resolveHumanProfile(''), null)
  assert.equal(resolveHumanProfile(undefined), null)
  assert.equal(resolveHumanProfile('normal').name, 'normal')
  assert.equal(resolveHumanProfile('careful').name, 'careful')
  assert.equal(resolveHumanProfile('什么鬼').name, 'fast')
})

test('bezierPath：终点精确、走完位移、带弯折与微颤', () => {
  const rng = mulberry32(9)
  const from = { x: 10, y: 20 }
  const to = { x: 410, y: 260 }
  const pts = bezierPath(from, to, rng, HUMAN_PROFILES.normal)
  assert.ok(pts.length >= HUMAN_PROFILES.normal.moveSteps[0])
  const last = pts[pts.length - 1]
  assert.deepEqual(last, to)
  /* 每一步都在推进（x 单调不减），且不越界太多 */
  let prevX = from.x
  for (const p of pts) {
    assert.ok(p.x >= prevX - 0.5, '轨迹不该往回退')
    prevX = p.x
    assert.ok(p.x >= from.x - 2 && p.x <= to.x + 2)
  }
  /* 弯折：中段不应严格落在直线上 */
  const mid = pts[Math.floor(pts.length / 2)]
  const lineY = from.y + ((to.y - from.y) * (mid.x - from.x)) / (to.x - from.x)
  assert.ok(Math.abs(mid.y - lineY) > 0.2, '轨迹应该有侧向弯折')
  /* 不同种子 → 不同轨迹（不是固定曲线） */
  const other = bezierPath(from, to, mulberry32(10), HUMAN_PROFILES.normal)
  assert.notDeepEqual(pts, other)
})

test('bezierPath：原地点按不产生多余移动', () => {
  const pts = bezierPath({ x: 5, y: 5 }, { x: 5.5, y: 5.4 }, mulberry32(3), HUMAN_PROFILES.fast)
  assert.deepEqual(pts, [{ x: 5.5, y: 5.4 }])
})

test('typingPlan：拼回原文、延迟在档位区间内、含停顿', () => {
  const text = 'hello taobao 你好'
  const rng = mulberry32(11)
  const profile = HUMAN_PROFILES.fast
  const events = typingPlan(text, rng, profile)
  const typed = events.map((e) => (e.type === 'key' ? e.key : '')).join('')
  assert.equal(typed, text)
  for (const e of events) {
    if (e.type === 'key') assert.ok(e.delayMs >= profile.typeMin && e.delayMs <= profile.typeMax, `延迟越界 ${e.delayMs}`)
    if (e.type === 'wait') assert.ok(e.ms >= profile.pauseMs[0] && e.ms <= profile.pauseMs[1])
  }
})

test('typingPlan：打字间隔不是常数（有抖动，不是同一个值）', () => {
  const events = typingPlan('abcdefghijklmnop', mulberry32(12), HUMAN_PROFILES.fast)
  const delays = events.filter((e) => e.type === 'key').map((e) => e.delayMs)
  /* fast 档是「快打」节奏（多数 0–3ms，靠热键事件密度像人），所以看分布而不是看绝对方差：
     只要不是所有键同一个间隔，行为模型就没法用一个常数拟合。 */
  const distinct = new Set(delays)
  assert.ok(distinct.size >= 2, `所有按键间隔完全一致：${[...distinct].join(',')}`)
  assert.ok(delays.every((d) => d >= 0), '间隔不能为负')
})

test('typoKeyFor + typingPlan：打错只落在邻键、且会回退', () => {
  const rng = mulberry32(5)
  assert.ok('sq'.includes(typoKeyFor('a', rng)))
  assert.ok('vn'.includes(typoKeyFor('b', rng)))
  assert.equal(typoKeyFor('1', rng), '')
  const profile = { ...HUMAN_PROFILES.careful, typoRate: 1, pauseChance: 0 }
  const events = typingPlan('asdf', mulberry32(6), profile)
  const typos = events.filter((e) => e.type === 'typo')
  assert.ok(typos.length >= 1, 'typoRate=1 应该出现打错')
  for (const t of typos) {
    /* 邻键集合里可能有跟上一个字符相同的字母（s 的邻键含 a），只校验是合法小写字母 */
    assert.match(t.key, /^[a-z]$/)
    assert.ok(t.fixMs > 0)
  }
})

test('scrollPlan：分量之和等于总位移、步数与间隔合法', () => {
  const rng = mulberry32(13)
  for (const distance of [600, -600, 123]) {
    const plan = scrollPlan(distance, rng, HUMAN_PROFILES.normal)
    assert.ok(plan.length >= HUMAN_PROFILES.normal.scrollSteps[0])
    assert.ok(plan.length <= HUMAN_PROFILES.normal.scrollSteps[1])
    const sum = plan.reduce((a, b) => a + b.dy, 0)
    assert.equal(sum, distance)
    for (const step of plan) {
      assert.ok(step.delayMs >= HUMAN_PROFILES.normal.scrollIntervalMs[0])
      assert.ok(step.delayMs <= HUMAN_PROFILES.normal.scrollIntervalMs[1])
    }
    /* 不是一口气滚完 */
    assert.ok(new Set(plan.map((s) => s.dy)).size > 1)
  }
})

test('stealthInitScript：语法可解析，覆盖关键指纹', () => {
  const src = stealthInitScript({ platform: 'Win32', languages: ['zh-CN', 'en-US'] })
  assert.equal(typeof src, 'string')
  assert.ok(src.length > 500)
  /* 只校验语法（不真的在 Node 里跑 DOM 补丁） */
  assert.doesNotThrow(() => new Function(src))
  for (const marker of ['webdriver', 'chrome.runtime', 'plugins', 'languages', 'WebGLRenderingContext', 'UNMASKED', 'nativeToString']) {
    assert.ok(src.includes(marker), `补丁缺少 ${marker}`)
  }
})

/* 拖拽轨迹回归：dragBetween 用 moveSteps [18,34]。练手台（bench/captcha-lab.mjs）实测
 * 滑块/旋转 100% 通过且轨迹拟真；这里钉住轨迹特征，防止以后性能优化把拖拽退化成瞬移。 */
test('bezierPath 拖拽档：点数充足、终点精确、速度非匀速、有侧向弯折', () => {
  const dragProfile = { ...HUMAN_PROFILES.fast, moveSteps: [18, 34] }
  for (let seed = 1; seed <= 12; seed += 1) {
    const rng = mulberry32(seed)
    const from = { x: 100, y: 200 }
    const to = { x: 380, y: 200 }
    const path = bezierPath(from, to, rng, dragProfile)
    assert.ok(path.length >= 18 && path.length <= 34, `点数 ${path.length}`)
    assert.deepEqual(path[path.length - 1], to)
    const dxs = path.map((p, i) => (i ? p.x - path[i - 1].x : p.x - from.x))
    /* 非匀速：min-jerk 速度模型必然有大有小 */
    assert.ok(Math.max(...dxs) - Math.min(...dxs) > 1, '速度恒定=机器')
    /* 单步不瞬移 */
    assert.ok(Math.max(...dxs.map(Math.abs)) <= 90)
    /* 侧向弯折（水平拖拽时 y 不该是一条直线） */
    assert.ok(Math.max(...path.map((p) => Math.abs(p.y - from.y))) > 0.5)
  }
})

test('stealthInitScript：语法合法 + 补齐一致性缺口（5 插件/mimeTypes/csi/screen/UA-CH 覆盖）', () => {
  const src = stealthInitScript({
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
    uaFull: '156.0.8078.4',
    screen: { width: 1920, height: 1080 },
  })
  /* 只编译不执行：确认注入脚本没有语法错误（语法错会让整页指纹补丁失效）。 */
  assert.doesNotThrow(() => new Function(src))
  for (const needle of [
    'Microsoft Edge PDF Viewer', 'WebKit built-in PDF',   // 真 Chrome 是 5 个 PDF 插件
    'mimeTypes', 'pdfViewerEnabled',
    'chrome.csi', 'chrome.loadTimes',
    'Screen.prototype', '"screenW":1920', '"availH":1040',
    'userAgentData', 'platformVersion', 'formFactors',
  ]) assert.ok(src.includes(needle), `缺少补丁: ${needle}`)
  /* UA-CH 必须无条件覆盖（新无头自带 userAgentData 且带 HeadlessChrome brand）。 */
  assert.ok(!src.includes('if (!navigator.userAgentData)'), '不能只补「没有」的情况')
})
