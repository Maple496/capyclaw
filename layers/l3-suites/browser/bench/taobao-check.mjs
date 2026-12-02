/**
 * 淘宝人机识别体检（验收考题）：拿真实站点当「考官」，看我们的浏览器在风控眼里
 * 像不像真人，以及被拦时的具体信号。
 *
 * 用法：
 *   node bench/taobao-check.mjs                        # 默认：拟人 fast + 指纹补丁
 *   node bench/taobao-check.mjs --profile=normal       # 慢一点但更像人
 *   node bench/taobao-check.mjs --profile=off --stealth=0   # 对照组：机器节奏 + 裸指纹
 *   node bench/taobao-check.mjs --solve                # 出现滑块时用拟人拖拽试一次
 *
 * 输出：控制台 JSON 摘要 + bench/out/taobao-<时间戳>[-profile].png 截图。
 * 不做任何验证码破解：只做「拟人输入」这一件事，结果如实报告。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBrowserEngine } from '../src/mcp/engine.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const args = new Map(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a)
  return m ? [m[1], m[2] === undefined ? '1' : m[2]] : [a, '1']
}))
const profile = args.get('profile') || 'fast'
const stealth = args.get('stealth') === undefined ? true : args.get('stealth') !== '0'
const solve = args.has('solve')
const flow = args.get('flow') || 'page'
const url = args.get('url') || 'https://www.taobao.com/'
const stamp = new Date().toISOString().replace(/[:.]/g, '-')

const outDir = path.join(here, 'out')
fs.mkdirSync(outDir, { recursive: true })
const hostDir = path.join(here, 'tmp', `taobao-${stamp}`)
fs.mkdirSync(hostDir, { recursive: true })

const DIAG = `(() => {
  const vis = (el) => !!el && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0);
  const q = (sel) => { try { return document.querySelector(sel) } catch (e) { return null } };
  const visible = (sel) => vis(q(sel));
  let webglVendor = '', webglRenderer = '';
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext) { webglVendor = String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)); webglRenderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)); }
    }
  } catch (e) {}
  const body = (document.body && document.body.innerText || '').slice(0, 4000);
  const riskWords = ['拖动滑块', '滑动验证', '安全验证', '请按住滑块', '人机验证', '验证码', '访问受限', '异常流量', '系统繁忙'];
  return {
    url: location.href,
    title: document.title || '',
    readyState: document.readyState,
    origin: location.origin,
    fingerprint: {
      webdriver: navigator.webdriver,
      userAgent: navigator.userAgent,
      languages: navigator.languages,
      platform: navigator.platform,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory,
      plugins: (() => { try { return navigator.plugins ? navigator.plugins.length : -1 } catch (e) { return -2 } })(),
      pluginNames: (() => { try { return Array.prototype.map.call(navigator.plugins || [], (p) => p.name) } catch (e) { return [] } })(),
      hasChromeRuntime: !!(window.chrome && window.chrome.runtime),
      chromeKeys: window.chrome ? Object.keys(window.chrome) : [],
      webglVendor,
      webglRenderer,
      notificationPermission: typeof Notification !== 'undefined' ? Notification.permission : 'none',
    },
    challenge: {
      sliderHandle: visible('#nc_1_n1z') || visible('[id^="nc_1"]'),
      ncContainer: visible('.nc-container') || visible('.nc_scale') || visible('.nc_wrapper'),
      punishFrame: visible('iframe[src*="punish"]') || visible('iframe[src*="_____tmd_____"]'),
      punishFramePreloaded: q('iframe[src*="punish"]') || q('iframe[src*="_____tmd_____"]'),
      baxia: visible('.baxia-dialog') || visible('#bx-iframe'),
      loginWall: /login\\.taobao|signin/.test(location.href),
      riskWords: riskWords.filter((w) => body.includes(w)),
    },
    frames: Array.prototype.map.call(document.querySelectorAll('iframe'), (f) => ({ src: String(f.src || '').slice(0, 120), visible: vis(f) })).slice(0, 8),
    bodySample: body.replace(/\\s+/g, ' ').slice(0, 300),
  };
})()`

const engine = await createBrowserEngine({
  hostDir,
  config: {
    headless: true,
    allowEvaluate: true,
    humanize: profile !== 'off',
    humanizeProfile: profile,
    stealth,
    restoreTabs: false,
    reapOrphans: false,
  },
})

const report = { profile, stealth, solve, at: new Date().toISOString(), steps: [] }
const step = async (name, fn) => {
  const started = Date.now()
  try {
    const value = await fn()
    report.steps.push({ name, ms: Date.now() - started, ok: true, value })
    return value
  } catch (error) {
    report.steps.push({ name, ms: Date.now() - started, ok: false, error: String(error?.message || error).slice(0, 300), code: error?.code })
    return null
  }
}

try {
  await step('navigate', async () => {
    const out = await engine.navigate({ url })
    return { tab: out.tab, url: out.url, title: out.title, elements: out.snapshot.elements, timedOut: out.timedOut }
  })
  await step('settle-2.5s', () => engine.wait({ ms: 2500 }))
  const diag = await step('diagnose', async () => (await engine.evaluate({ script: DIAG })).result)
  report.diagnosis = diag
  const snap = await step('snapshot', async () => {
    const out = await engine.snapshot({})
    return { elements: out.elements, chars: out.text.length, head: out.text.split('\n').slice(0, 12) }
  })
  report.snapshot = snap
  const shot = await step('screenshot', async () => {
    const out = await engine.screenshot({})
    const file = path.join(outDir, `taobao-${stamp}-${profile}${stealth ? '' : '-nostealth'}.png`)
    fs.writeFileSync(file, Buffer.from(out.data, 'base64'))
    return { file, bytes: out.bytes }
  })
  report.screenshot = shot

  if (flow === 'search') {
    /* 真实交互考核：在搜索框按人的节奏输入关键词并回车，看结果页是否弹人机验证。 */
    const keyword = args.get('keyword') || '机械键盘'
    await step('search', async () => {
      const out = await engine.act({
        steps: [{ op: 'fill', selector: '#q', text: keyword, submit: true }],
        stopOnError: true,
      })
      return { failed: out.failed, results: out.results, elements: out.snapshot.elements, url: out.snapshot.url }
    })
    await step('settle-3s-after-search', () => engine.wait({ ms: 3000 }))
    report.afterSearch = await step('diagnose-after-search', async () => (await engine.evaluate({ script: DIAG })).result)
    report.afterSearchSnapshot = await step('snapshot-after-search', async () => {
      const out = await engine.snapshot({})
      return { url: out.url, title: out.title, elements: out.elements, chars: out.text.length, head: out.text.split('\n').slice(0, 15) }
    })
    await step('screenshot-after-search', async () => {
      const out = await engine.screenshot({})
      const file = path.join(outDir, `taobao-${stamp}-${profile}-search.png`)
      fs.writeFileSync(file, Buffer.from(out.data, 'base64'))
      return { file, bytes: out.bytes }
    })
  }

  if (solve && diag && diag.challenge.ncContainer) {
    const handle = diag.challenge.sliderHandle ? '#nc_1_n1z' : null
    await step('drag-slider', async () => {
      const out = await engine.drag({ selector: handle || '.nc_scale', dx: 320, steps: 30 })
      return { moved: out.moved, elements: out.snapshot.elements }
    })
    await step('settle-1.5s', () => engine.wait({ ms: 1500 }))
    report.afterDrag = await step('diagnose-after', async () => (await engine.evaluate({ script: DIAG })).result)
    await step('screenshot-after', async () => {
      const out = await engine.screenshot({})
      const file = path.join(outDir, `taobao-${stamp}-${profile}-after-drag.png`)
      fs.writeFileSync(file, Buffer.from(out.data, 'base64'))
      return { file }
    })
  }
} finally {
  await engine.close()
}

const verdict = (() => {
  const d = report.afterSearch || report.diagnosis
  if (!d) return 'no-diagnosis'
  if (d.challenge.punishFrame || d.challenge.baxia) return 'BLOCKED_PUNISH'
  if (d.challenge.ncContainer || d.challenge.sliderHandle) return 'CHALLENGE_SLIDER'
  if (d.challenge.loginWall) return 'LOGIN_WALL'
  if (d.fingerprint.webdriver) return 'FINGERPRINT_LEAK_WEBDRIVER'
  if (d.challenge.riskWords.length) return 'RISK_TEXT'
  return 'PASS_NO_CHALLENGE'
})()
report.verdict = verdict
report.summary = JSON.stringify(report, null, 2)
const file = path.join(outDir, `taobao-${stamp}-${profile}${stealth ? '' : '-nostealth'}.json`)
fs.writeFileSync(file, report.summary)
console.log(report.summary)
console.log(`\nVERDICT: ${verdict}\nREPORT: ${file}`)
