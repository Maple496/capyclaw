import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

/* 空态遮罩的显隐必须有两条独立的保障：
 * 1) `[data-empty] { display: grid }` 是作者样式，会盖掉浏览器默认的 `[hidden] { display: none }`，
 *    所以 HTML 里必须再写一条 `[data-empty][hidden] { display: none }`；
 * 2) JS 里还要用行内 style 兜底，免得哪天样式表再被改回原样。
 * 这两条任何一条丢掉，结果都是「有稿子但画面被空态遮罩盖住」——出过这个 bug。 */

const here = path.dirname(fileURLToPath(import.meta.url))
const editorDir = path.join(here, '..', 'src', 'editor')

test('空态遮罩：CSS 里有一条压过 [data-empty] 的隐藏规则', async () => {
  const html = await readFile(path.join(editorDir, 'index.html'), 'utf8')
  assert.match(
    html,
    /\[data-empty\]\[hidden\]\s*\{\s*display:\s*none;?\s*\}/,
    'index.html 缺少 `[data-empty][hidden] { display: none }`：hidden 属性会被 [data-empty] 的 display:grid 盖掉',
  )
  /* 隐藏规则必须排在 `[data-empty]` 基础规则之后，否则同权重下先出现的会赢 */
  const base = html.indexOf('[data-empty] {')
  const hidden = html.indexOf('[data-empty][hidden]')
  assert.ok(base >= 0, 'index.html 缺少 [data-empty] 基础样式')
  assert.ok(hidden > base, '隐藏规则必须写在 [data-empty] 基础样式之后')
})

test('空态遮罩：JS 用行内 display 兜底，不只依赖 hidden 属性', async () => {
  const source = await readFile(path.join(editorDir, 'ui.js'), 'utf8')
  assert.match(source, /element\.style\.display\s*=\s*'none'/, 'ui.js 隐藏空态时没有写行内 display:none')
  assert.match(source, /element\.style\.display\s*=\s*'grid'/, 'ui.js 显示空态时没有把行内 display 还原')
})
