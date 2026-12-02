/**
 * 安装产物验收：从 suite 的 node_modules 里加载 ppt-workbench 的工具表，
 * 用一份假 deck 跑 ppt_inspect，看模型实际会读到什么。
 *
 * 用法：node artifacts/check-install-inspect.mjs
 */
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const ROOT = resolve('artifacts/suites/ppt/package/node_modules/@capyclaw/ppt-workbench')
const load = (rel) => import(pathToFileURL(resolve(ROOT, rel)).href)

const { CAPABILITIES } = await load('server/tools/capabilities/index.mjs')
const tools = CAPABILITIES.flatMap((cap) => cap.tools)
console.log(`capabilities=${CAPABILITIES.length} tools=${tools.length}`)
console.log('has ppt_inspect:', tools.some((t) => t.name === 'ppt_inspect'))
console.log('has ppt_screenshot:', tools.some((t) => t.name === 'ppt_screenshot'))
const shot = tools.find((t) => t.name === 'ppt_screenshot')
console.log('ppt_screenshot params:', Object.keys(shot.inputSchema.properties || {}).join(','))
const inspect = tools.find((t) => t.name === 'ppt_inspect')
console.log('ppt_inspect requires deck only:', inspect && inspect.inputSchema.properties.slide ? 'slide ok' : 'missing slide')

/* 假 deck：17 页里第 3 页是「数字被挤成两行」的 stat 页 */
const { buildDeck } = await load('core/deck-layout.js')
const pages = []
for (let i = 0; i < 17; i += 1) {
  if (i === 2) {
    pages.push({
      layout: 'stat',
      title: '深圳：三个数字',
      stats: [
        { value: '一万二千三百', label: '常住人口（万人）' },
        { value: '8,642', label: '地区生产总值' },
        { value: '17.9', label: '增速' },
      ],
    })
  } else {
    pages.push({ layout: 'bullets', title: `第 ${i + 1} 页`, bullets: ['甲', '乙', '丙'] })
  }
}
const deck = buildDeck({ title: '深圳城市观察', slides: pages })

const ctx = { deck: { read: async () => ({ deck }) } }
const single = await inspect.handler({ slide: 3 }, ctx)
console.log('\n===== ppt_inspect {slide:3} =====')
console.log(single.text)
console.log(`\n[单页报告 ${single.text.length} 字符]`)

const whole = await inspect.handler({}, ctx)
console.log('\n===== ppt_inspect（整份，前 12 行）=====')
console.log(whole.text.split('\n').slice(0, 12).join('\n'))
console.log(`\n[整份报告 ${whole.text.length} 字符]`)

try {
  await inspect.handler({ slide: 99 }, ctx)
} catch (error) {
  console.log('\n越界报错:', error.message)
}
try {
  await inspect.handler({ slide: '不存在' }, ctx)
} catch (error) {
  console.log('找不到报错:', error.message)
}
