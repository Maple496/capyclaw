import { compileManuscript } from '../../src/core/manuscript/compile.mjs'
const show = (label, src) => {
  const c = compileManuscript(src)
  console.log(label, '| ok:', c.ok, '| findings:', c.findings.map((f) => `${f.level}/${f.kind}/${f.message}`))
}
show('chart-no-fence', '## 空图 {#p1 layout=chart}\ntitle: 只有标题\n')
show('formula-no-math', '## 公式 {#p1 layout=formula}\ntitle: 没有公式\n')
show('formula-ok', '## 增长率 {#p1 layout=formula}\ntitle: 增长率\n$$ g = \\frac{a}{b} $$\ncaption: 按几何平均\n')
const c = compileManuscript('## 增长率 {#p1 layout=formula}\ntitle: 增长率\n$$ g = \\frac{a}{b} $$\ncaption: 按几何平均\n')
console.log('slide elems:', c.deck.slides[0].elements.map((e) => [e.type, e.latex || String(e.content || '').slice(0, 40)]))
