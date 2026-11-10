import { compileManuscript } from '../../src/core/manuscript/compile.mjs'
import { auditDeck } from '../../src/core/audit.js'

const SRC = `---
title: 三类新版式
background: #14306b
accent: #f5b301
---
## 表格 {#p1 layout=table}
title: 各区域目标与达成
| 区域 | 目标 | 达成 |
| 华东 | 70 | 92% |
| 华南 | 66 | 88% |
| 华北 | 58 | 81% |

## 图表 {#p2 layout=chart}
title: 三年增长
\`\`\`chart
type: bar
labels: 2022, 2023, 2024
series: 12, 34, 56
\`\`\`

## 公式 {#p3 layout=formula}
title: 增长率
$$ g = \\frac{V_t - V_{t-1}}{V_{t-1}} $$
caption: 年复合增长率按几何平均

## 推断成图表 {#p4}
title: 不带 layout 也应该认出来
\`\`\`chart
type: line
labels: 一, 二, 三
series: 3, 5, 9; 2, 4, 8
legends: 甲, 乙
smooth: true
\`\`\`
`

const c = compileManuscript(SRC)
console.log('ok:', c.ok, '| slides:', c.deck.slides.length, '| ms:', c.stats.ms.toFixed(2))
for (const f of c.findings) console.log(' find:', f.level, f.kind, f.message)
for (const [i, s] of c.deck.slides.entries()) {
  console.log(`[${i}] ${s.id} bg=${s.background?.color} elements=${s.elements.map((e) => e.type).join(',')}`)
}
const a = auditDeck(c.deck)
console.log('audit:', a.pass, a.score, 'issues:', a.issues.length)
if (a.issues.length) console.log(a.issues.slice(0, 5))
