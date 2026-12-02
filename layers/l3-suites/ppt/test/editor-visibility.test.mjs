/**
 * 渲染面可见性（表面生命周期标准 §2/§5）PPT 线回归：
 *   1. session.js 的 applyRenderVisibility：hidden/detached 置挂起旗标并广播事件，
 *      foreground/background 清零；旗标只关渲染面，不碰桥接。
 *   2. index.html 图片看门狗：挂起时每 tick 直接跳过——不扫描、不重试、不累加
 *      退避计数；恢复前台后下一 tick 从挂起前的进度接着走（首次重试仍是 _1）。
 *   3. 接线守护：session.js 把 onVisibility 传给共享 client；main.js 保留
 *      visibilitychange 归属上报，并在 render-visibility foreground 时补报。
 *
 * 看门狗是 index.html 内联 IIFE（非模块），用 node:vm 抽出来跑：setInterval 被
 * 捕获成可手动触发的 tick，document.images 的读取次数可数——「不扫描」有硬证据。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const EDITOR = path.resolve(HERE, '..', 'src', 'editor')

/* session.js 顶层按 document.baseURI 算 API_BASE，import 前先垫最小 DOM。 */
globalThis.document = { baseURI: 'http://127.0.0.1/capyclaw/ppt/' }
const { applyRenderVisibility } = await import('../src/editor/session.js')

/* ---- 1. applyRenderVisibility 单元 ---- */

function stubWin() {
  const events = []
  return {
    events,
    CustomEvent: class {
      constructor(type, opts) { this.type = type; this.detail = opts && opts.detail }
    },
    dispatchEvent(ev) { events.push(ev); return true },
  }
}

test('applyRenderVisibility：hidden/detached 挂起，foreground/background 恢复，均广播状态', () => {
  for (const [state, suspended] of [
    ['hidden', true], ['detached', true], ['foreground', false], ['background', false],
  ]) {
    const win = stubWin()
    const ret = applyRenderVisibility(state, win)
    assert.equal(ret, suspended, state)
    assert.equal(win.__CAPYCLAW_RENDER_SUSPENDED__, suspended, state)
    assert.equal(win.events.length, 1, state)
    assert.equal(win.events[0].type, 'capyclaw:render-visibility')
    assert.deepEqual(win.events[0].detail, { state })
  }
})

test('applyRenderVisibility：无 CustomEvent/dispatchEvent 的环境只置旗标不抛错', () => {
  const win = {}
  assert.equal(applyRenderVisibility('hidden', win), true)
  assert.equal(win.__CAPYCLAW_RENDER_SUSPENDED__, true)
  assert.equal(applyRenderVisibility('foreground', win), false)
  assert.equal(win.__CAPYCLAW_RENDER_SUSPENDED__, false)
})

/* ---- 2. 图片看门狗挂起（vm 抽内联脚本） ---- */

function bootWatchdog() {
  const html = fs.readFileSync(path.join(EDITOR, 'index.html'), 'utf8')
  /* 首个 <script src=…> 带属性不匹配裸 <script>，命中的就是看门狗内联块。 */
  const m = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(m, 'index.html 应含内联看门狗脚本')
  const intervals = []
  let scanCount = 0
  const win = {}
  const doc = {
    addEventListener() {},
    get images() { scanCount++; return doc._images },
    _images: [],
  }
  const sandbox = {
    window: win,
    document: doc,
    setInterval(fn, ms) { intervals.push({ fn, ms }); return intervals.length },
    Date, WeakMap, Math,
  }
  vm.createContext(sandbox)
  vm.runInContext(m[1], sandbox)
  return { win, doc, intervals, scans: () => scanCount }
}

function brokenImg() {
  return { src: 'http://127.0.0.1/media/abcdef1234567890', complete: true, naturalWidth: 0, tagName: 'IMG' }
}

test('看门狗：1500ms 周期；挂起时整 tick 跳过——不扫描、不改 src、不累加重试计数', () => {
  const { win, doc, intervals, scans } = bootWatchdog()
  assert.equal(intervals.length, 1)
  assert.equal(intervals[0].ms, 1500)
  const tick = intervals[0].fn
  const img = brokenImg()
  doc._images = [img]

  win.__CAPYCLAW_RENDER_SUSPENDED__ = true
  const before = scans()
  for (let i = 0; i < 10; i++) tick()
  assert.equal(scans(), before, '挂起期间不得读取 document.images（不扫描）')
  assert.equal(img.src, 'http://127.0.0.1/media/abcdef1234567890', '挂起期间不得重试改 src')

  /* 恢复前台：下一 tick 自然继续，且首次重试计数仍是 1（挂起期没有偷偷累加）。 */
  win.__CAPYCLAW_RENDER_SUSPENDED__ = false
  tick()
  assert.ok(scans() > before, '恢复后应重新扫描')
  assert.ok(img.src.includes('wbr='), '恢复后应带缓存穿透参数重试')
  assert.ok(/_1$/.test(img.src), '挂起 10 tick 后首次重试仍应是第 1 次（计数未累加）')
})

test('看门狗：恢复后重试退避照常（紧随的第二 tick 不重复重试）', () => {
  const { win, doc, intervals } = bootWatchdog()
  const tick = intervals[0].fn
  const img = brokenImg()
  doc._images = [img]
  win.__CAPYCLAW_RENDER_SUSPENDED__ = false
  tick()
  const first = img.src
  assert.ok(first.includes('wbr='))
  tick() /* 500ms 退避窗口内 */
  assert.equal(img.src, first, '退避窗口内不应再次重试')
})

/* ---- 3. 接线守护（静态） ---- */

test('接线：session.js 传 onVisibility；main.js foreground 补报且保留 visibilitychange', () => {
  const session = fs.readFileSync(path.join(EDITOR, 'session.js'), 'utf8')
  assert.ok(session.includes('onVisibility: (state) => applyRenderVisibility(state)'),
    'createEditorClient 必须收到 onVisibility（渲染面挂起接线）')
  const main = fs.readFileSync(path.join(EDITOR, 'main.js'), 'utf8')
  assert.ok(main.includes("document.addEventListener('visibilitychange'"),
    '既有 visibilitychange 归属上报必须保留')
  assert.ok(main.includes("window.addEventListener('capyclaw:render-visibility'"),
    'main.js 应监听渲染面可见性广播')
  assert.ok(/capyclaw:render-visibility[\s\S]{0,200}foreground[\s\S]{0,80}announceSession\(\)/.test(main),
    'foreground 时应补 announceSession')
})
