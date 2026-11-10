import test from 'node:test'
import assert from 'node:assert/strict'
import { parseManuscript } from '../src/core/manuscript/parse.mjs'
import { compileManuscript } from '../src/core/manuscript/compile.mjs'

const kinds = (fs, level) => fs.filter((f) => !level || f.level === level).map((f) => f.kind)

test('表格版式：| 行 | 变成 table 元素，首行是表头', () => {
  const c = compileManuscript(`## 目标 {#p1 layout=table}
title: 各区域目标
| 区域 | 目标 |
| 华东 | 70 |
| 华南 | 66 |
`)
  const el = c.deck.slides[0].elements.find((e) => e.type === 'table')
  assert.ok(el, '应该有 table 元素')
  assert.equal(el.data[0][0].style.bold, true)
  assert.equal(el.data[0][0].text, '区域')
  assert.equal(el.data[2][0].text, '华南')
})

test('表格在深底上用白字（对比度不会被打回）', () => {
  const c = compileManuscript(`---
background: #14306b
---
## 目标 {#p1 layout=table}
| 区域 | 目标 |
| 华东 | 70 |
`)
  const el = c.deck.slides[0].elements.find((e) => e.type === 'table')
  assert.equal(el.data[1][0].style.color, '#ffffff')
})

test('图表版式：围栏里的 labels/series 变成 chart 元素', () => {
  const c = compileManuscript(`## 增长 {#p1 layout=chart}
title: 三年增长
\`\`\`chart
type: line
labels: 2022, 2023, 2024
series: 12, 34, 56
smooth: true
\`\`\`
`)
  const el = c.deck.slides[0].elements.find((e) => e.type === 'chart')
  assert.equal(el.chartType, 'line')
  assert.deepEqual(el.data.labels, ['2022', '2023', '2024'])
  assert.deepEqual(el.data.series, [[12, 34, 56]])
  assert.equal(el.options.lineSmooth, true)
})

test('图表可以多组序列（; 分隔）并带图例', () => {
  const c = compileManuscript(`## 对比 {#p1 layout=chart}
\`\`\`chart
labels: 一, 二
series: 3, 5; 2, 8
legends: 甲, 乙
\`\`\`
`)
  const el = c.deck.slides[0].elements.find((e) => e.type === 'chart')
  assert.equal(el.data.series.length, 2)
  assert.deepEqual(el.data.series[1], [2, 8])
  assert.deepEqual(el.data.legends, ['甲', '乙'])
})

test('图表版式没有围栏时报 error，不会静默出一张空页', () => {
  const c = compileManuscript('## 空图 {#p1 layout=chart}\ntitle: 只有标题\n')
  assert.equal(c.ok, false)
  assert.deepEqual(kinds(c.findings, 'error'), ['layout-needs-chart'])
})

test('公式版式：$$ TeX $$ 变成 latex 元素，caption 进副标题位', () => {
  const c = compileManuscript(`## 增长率 {#p1 layout=formula}
title: 增长率
$$ g = \\frac{a}{b} $$
caption: 按几何平均
`)
  const el = c.deck.slides[0].elements.find((e) => e.type === 'latex')
  assert.ok(el.path && el.path.length > 0, 'path 必须已渲染')
  assert.equal(el.latex, 'g = \\frac{a}{b}')
  assert.ok(c.deck.slides[0].elements.some((e) => String(e.content || '').includes('按几何平均')))
})

test('多行 $$ 块也能解析', () => {
  const c = compileManuscript(`## 公式 {#p1 layout=formula}
$$
E = mc^2
$$
`)
  assert.equal(c.deck.slides[0].elements.find((e) => e.type === 'latex').latex, 'E = mc^2')
})

test('公式版式没有 $$ 时报 error', () => {
  const c = compileManuscript('## 公式 {#p1 layout=formula}\ntitle: 没有公式\n')
  assert.equal(c.ok, false)
  assert.deepEqual(kinds(c.findings, 'error'), ['layout-needs-formula'])
})

test('围栏类型不认识时报 warn 且内容忽略', () => {
  const p = parseManuscript(`## 页 {#p1 layout=bullets}
\`\`\`mermaid
graph TD
\`\`\`
- 一
`)
  assert.deepEqual(kinds(p.findings, 'warn'), ['unknown-fence'])
})

test('chart 围栏里的未知键报 warn，不影响其它数据', () => {
  const c = compileManuscript(`## 图 {#p1 layout=chart}
\`\`\`chart
labels: 一, 二
series: 1, 2
color: red
\`\`\`
`)
  assert.deepEqual(kinds(c.findings, 'warn'), ['chart-key'])
  assert.deepEqual(c.deck.slides[0].elements.find((e) => e.type === 'chart').data.series, [[1, 2]])
})

test('不含 layout 时按围栏/公式自动推断出版式', () => {
  const c = compileManuscript(`## 自动图 {#p1}
\`\`\`chart
labels: 一
series: 1
\`\`\`

## 自动式 {#p2}
$$ x^2 $$
`)
  assert.deepEqual(c.deck.slides.map((s) => s.id), ['lt_chart_page_0', 'lt_formula_1'])
  assert.deepEqual(kinds(c.findings, 'info'), ['layout-inferred', 'layout-inferred'])
})

test('三类新版式的编译是确定性的', () => {
  const src = `## 表 {#p1 layout=table}
| a | b |
| 1 | 2 |

## 图 {#p2 layout=chart}
\`\`\`chart
labels: x, y
series: 1, 2
\`\`\`

## 式 {#p3 layout=formula}
$$ a+b $$
`
  const strip = (c) => JSON.stringify({ deck: c.deck, findings: c.findings })
  assert.equal(strip(compileManuscript(src)), strip(compileManuscript(src)))
})
