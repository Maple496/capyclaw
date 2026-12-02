/**
 * 指纹一致性实测：stealth 开启的真浏览器（channel:chromium 新无头）+ 本地站回显请求头。
 * 检查「一眼假」的缺口是否都补齐：5 插件/mimeTypes/pdfViewerEnabled、UA-CH 无 Headless 且
 * 高熵字段齐全、screen 1920x1080、outerHeight>innerHeight、chrome.csi/loadTimes、
 * Accept-Language 与 Sec-CH-UA 请求头与 JS 口径一致。
 * 跑法：node bench/probe-fingerprint.mjs
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createBrowserEngine } from '../src/mcp/engine.mjs'

const PORT = 8904
let lastHeaders = null
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/headers')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(lastHeaders || {}))
    return
  }
  lastHeaders = req.headers
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<html><head><title>fp</title></head><body><h1>fp</h1><a href="/">a</a><a href="/">b</a><button>x</button></body></html>')
})

const REPORT = `(() => {
  const uad = navigator.userAgentData
  const he = uad ? uad.getHighEntropyValues(['platformVersion','architecture','bitness','model','uaFullVersion','fullVersionList','wow64','formFactors']) : null
  return Promise.resolve(he).then((h) => ({
    webdriver: navigator.webdriver,
    ua: navigator.userAgent,
    plugins: navigator.plugins.length,
    pluginNames: Array.from(navigator.plugins).map((p) => p.name),
    plugin0HasMime: !!(navigator.plugins[0] && navigator.plugins[0][0] && navigator.plugins[0][0].type),
    mimeTypes: navigator.mimeTypes.length,
    pdfViewerEnabled: navigator.pdfViewerEnabled,
    brands: uad ? uad.brands.map((b) => b.brand + '/' + b.version) : null,
    highEntropy: h,
    languages: navigator.languages,
    platform: navigator.platform,
    screen: [screen.width, screen.height, screen.availWidth, screen.availHeight, screen.colorDepth],
    inner: [innerWidth, innerHeight],
    outer: [outerWidth, outerHeight],
    csi: typeof chrome !== 'undefined' && typeof chrome.csi === 'function',
    loadTimes: typeof chrome !== 'undefined' && typeof chrome.loadTimes === 'function',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }))
})()`

await new Promise((r) => server.listen(PORT, '127.0.0.1', r))
const hostDir = path.join(import.meta.dirname, 'tmp', `fp-${Date.now()}`)
fs.mkdirSync(hostDir, { recursive: true })
const engine = await createBrowserEngine({
  hostDir,
  config: { headless: true, stealth: true, humanize: false, restoreTabs: false, reapOrphans: false, allowEvaluate: true },
})
await engine.navigate({ url: `http://127.0.0.1:${PORT}/` })
const { result } = await engine.evaluate({ script: REPORT })
const headers = await (await fetch(`http://127.0.0.1:${PORT}/headers`)).json()
await engine.close()
server.close()

console.log(JSON.stringify(result, null, 2))
console.log('\n请求头：')
console.log('  accept-language :', headers['accept-language'])
console.log('  sec-ch-ua       :', headers['sec-ch-ua'])
console.log('  user-agent      :', headers['user-agent'])

const checks = []
const check = (name, ok, detail) => checks.push({ name, ok, detail })
check('webdriver=false', result.webdriver === false, String(result.webdriver))
check('UA 无 Headless', !/Headless/.test(result.ua), result.ua)
check('plugins=5', result.plugins === 5, String(result.plugins))
check('插件[0] 带 mime', result.plugin0HasMime === true)
check('mimeTypes=2', result.mimeTypes === 2, String(result.mimeTypes))
check('pdfViewerEnabled', result.pdfViewerEnabled === true)
check('brands 无 Headless', (result.brands || []).every((b) => !/Headless/.test(b)), JSON.stringify(result.brands))
check('高熵 uaFullVersion 四段', /^\d+\.\d+\.\d+\.\d+$/.test(result.highEntropy?.uaFullVersion || ''), result.highEntropy?.uaFullVersion)
check('高熵 platformVersion 非空', !!result.highEntropy?.platformVersion, result.highEntropy?.platformVersion)
check('高熵 formFactors', JSON.stringify(result.highEntropy?.formFactors) === '["Desktop"]')
check('screen=1920x1080', result.screen[0] === 1920 && result.screen[1] === 1080, JSON.stringify(result.screen))
check('availH=1040', result.screen[3] === 1040, String(result.screen[3]))
check('outerHeight>innerHeight', result.outer[1] > result.inner[1], `${result.outer[1]} vs ${result.inner[1]}`)
check('chrome.csi/loadTimes', result.csi && result.loadTimes)
check('languages zh-CN 优先', result.languages[0] === 'zh-CN', JSON.stringify(result.languages))
check('Accept-Language 头 zh-CN', /zh-CN/.test(headers['accept-language'] || ''), headers['accept-language'])
check('Sec-CH-UA 头无 Headless', !/Headless/.test(headers['sec-ch-ua'] || ''), headers['sec-ch-ua'])
check('Sec-CH-UA 头含 Google Chrome', /Google Chrome/.test(headers['sec-ch-ua'] || ''), headers['sec-ch-ua'])
/* JS 品牌清单与网络头必须同一份（口径不一致=检测点） */
const headerBrands = (headers['sec-ch-ua'] || '').split(',').map((s) => s.trim().split(';')[0].replace(/"/g, '')).filter(Boolean).sort()
const jsBrands = (result.brands || []).map((b) => b.split('/')[0]).sort()
check('JS brands == 头 brands', JSON.stringify(headerBrands) === JSON.stringify(jsBrands), `${JSON.stringify(jsBrands)} vs ${JSON.stringify(headerBrands)}`)
check('UA 头与 JS 一致', headers['user-agent'] === result.ua)

console.log('\n一致性检查：')
let fail = 0
for (const c of checks) {
  if (!c.ok) fail++
  console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}${c.ok ? '' : '  → ' + c.detail}`)
}
console.log(fail === 0 ? '\nPASS：指纹口径全部一致。' : `\nFAIL：${fail} 项不一致。`)
process.exit(fail === 0 ? 0 : 1)
