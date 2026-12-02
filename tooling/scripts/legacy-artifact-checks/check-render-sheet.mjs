/**
 * 验证截图渲染分支（不需要浏览器）：
 *  - 带 indices → 调 PptApp.renderSlides({indices, width, format, quality}) 并直接返回该页原图；
 *  - 不带 indices → 走 contact sheet，整份拼图的每页宽度不再是 320px。
 *
 * 前提：仓库根的 node_modules/@capyclaw/document-workbench 是 workspace 链接（Junction）。
 * 用法：node artifacts/check-render-sheet.mjs
 */
import { renderSheet } from '../../layers/l3-suites/ppt/src/editor/screenshot.js'

const calls = []
const fakeApp = {
  getSlides: () => Array.from({ length: 17 }, (_, i) => ({ id: `s${i}` })),
  async renderSlides(options) {
    calls.push(options)
    const n = Array.isArray(options.indices) ? options.indices.length : 17
    return Array.from({ length: n }, () => 'data:image/jpeg;base64,AAAA')
  },
}

const single = await renderSheet(fakeApp, { indices: [2], width: 1200 })
console.log('单页返回:', single.slice(0, 34), `(${single.length} 字符)`)
console.log('传给 renderSlides:', JSON.stringify(calls[0]))

const dflt = await renderSheet(fakeApp, { indices: [4] })
console.log('未指定宽度时:', JSON.stringify(calls[1]), '(默认 1200)')

/* 整份拼图：17 页 → 每页 400px，不再缩到 320px */
calls.length = 0
let sheet
try {
  sheet = await renderSheet(fakeApp, {})
} catch (error) {
  sheet = `(node 里没有 Image/canvas，拼图分支预期失败：${error.message})`
}
console.log('拼图分支调用:', JSON.stringify(calls[0]))
console.log('拼图结果:', String(sheet).slice(0, 60))
