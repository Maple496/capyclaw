/** 能力 chip 渲染：catalog capabilities 是 {id,title,description} 对象——显示 title（回退 id），
 * description 进 title 属性 tooltip；兼容纯字符串。从 app.js 按标记提取纯函数进 vm 直测。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const src = readFileSync(path.join(HERE, '..', 'ui', 'app.js'), 'utf8')
const m = src.match(/\/\* cap-chips:start[\s\S]*?\*\/([\s\S]*?)\/\* cap-chips:end \*\//)
assert.ok(m, 'app.js 应含 cap-chips 标记段')
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const ctx = vm.createContext({ esc })
vm.runInContext(`${m[1]}\nglobalThis.capChip = capChip`, ctx)
const capChip = ctx.capChip

test('能力 chip：对象取 title，description 进 title 属性', () => {
  const html = capChip({ id: 'ppt.authoring', title: '成稿与改稿', description: '大纲成稿、块级编辑' })
  assert.equal(html, '<span class="chip" title="大纲成稿、块级编辑">成稿与改稿</span>')
  assert.ok(!html.includes('[object Object]'))
})

test('能力 chip：无 title 回退 id；纯字符串兼容；空值安全', () => {
  assert.equal(capChip({ id: 'x.y' }), '<span class="chip">x.y</span>')
  assert.equal(capChip('旧字符串'), '<span class="chip">旧字符串</span>')
  assert.equal(capChip(null), '')
  assert.equal(capChip({}), '<span class="chip"></span>')
})

test('能力 chip：description 引号/尖括号被转义（属性安全）', () => {
  const html = capChip({ id: 'a', title: 'T', description: '说"你好" <b>&</b>' })
  assert.ok(html.includes('title="说&quot;你好&quot; &lt;b&gt;&amp;&lt;/b&gt;"'))
})

test('能力 chip：catalog 真实数据渲染无 [object Object]；两处详情都走 capChip', () => {
  const catalog = JSON.parse(readFileSync(path.join(HERE, '..', 'lib', 'catalog.json'), 'utf8'))
  for (const app of catalog.apps) {
    for (const c of app.capabilities || []) {
      const html = capChip(c)
      assert.ok(!html.includes('[object Object]'), `${app.id} 能力渲染不得为对象字符串`)
      if (typeof c === 'object' && c.title) assert.ok(html.includes(`>${esc(c.title)}<`), `${app.id} 应显示 title`)
    }
  }
  assert.equal((src.match(/\.map\(capChip\)/g) || []).length, 2, 'openDetail 与 openWallDetail 都应走 capChip')
  assert.ok(!src.includes('${esc(c)}</span>'), '旧 bug 渲染不得残留')
})
