/**
 * 端到端验收（v2）：走真实 MCP 端点（独立 relay + state 副本），逐条验证修复。
 * 用法：node artifacts/e2e-verify.mjs http://127.0.0.1:<port>/mcp
 */
import { writeFileSync } from 'node:fs'

const MCP = process.argv[2]
if (!MCP) throw new Error('用法：node e2e-verify.mjs <http://127.0.0.1:PORT/mcp>')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  —  ' + detail : ''}`)
}

async function tool(name, args) {
  const t0 = Date.now()
  const res = await fetch(MCP, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const json = await res.json()
  const out = json.result || json.error || {}
  const parts = out.content || []
  const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
  const image = parts.find((p) => p.type === 'image') || null
  let data = null
  try { data = JSON.parse(text) } catch { /* 纯文本回执 */ }
  return { ms: Date.now() - t0, text, data, image, raw: out }
}

/* ---------- 1. 契约 ---------- */
{
  const d = (await tool('ppt_capabilities', {})).data
  check('工具面 32 个且含 ppt_inspect', d?.toolCount === 32 && d.tools.some((t) => t.name === 'ppt_inspect'),
    `version=${d?.packageVersion} tools=${d?.toolCount}`)
  const v = String(d?.packageVersion || '0.0.0').split('.').map(Number)
  const atLeast = v[0] > 2 || (v[0] === 2 && (v[1] > 5 || (v[1] === 5 && v[2] >= 57)))
  check('版本 >= 2.5.57（含 recolor/对比度修复）', atLeast, `packageVersion=${d?.packageVersion}`)
}

/* ---------- 2. 贴边按字墨判（用户画布上拖过副标题框） ---------- */
{
  const r = await tool('ppt_inspect', { slide: 1 })
  check('封面不再误报「贴边」', !r.text.includes('贴边'), r.text.split('\n')[0])
}

/* ---------- 3. 写一份三页稿（深底） ---------- */
const SRC = `---
title: 端到端验证
preset: clean
background: #0b1020
---
## 封面 {#p1 layout=cover}
title: 端到端验证
kicker: 修复验收
subtitle: 一份用来跑通全链路的稿子
foot: 2026-11-10

## 三个数字 {#p2 layout=stat}
| 1798.95万 | 常住人口 |
| 3.68 万亿元 | 地区生产总值 |
| 35.87 万件 | 发明专利 |

## 要点 {#p3 layout=bullets}
title: 这一版修了什么
- 期望 deck 不再变成数字 0 | 读稿不再永远报不同步
- 文字与样式分开比较 | 只换颜色不再报「文字不一致」
- 贴边按字墨判 | 宽框短文案不再误报
`
{
  const r = await tool('ppt_write', { src: SRC })
  check('ppt_write 3 页', r.data?.ok === true && r.data?.pages === 3, `ok=${r.data?.ok} pages=${r.data?.pages} findings=${(r.data?.findings || []).length}`)
}
{
  const r = await tool('ppt_outline', { withSource: false })
  check('写完立刻 inSync（旧版永远 false）', r.data?.inSync === true, `drift=${JSON.stringify(r.data?.drift || null)}`)
  check('块表 3 块、0 findings', (r.data?.blockIds || []).length === 3 && (r.data?.findings || []).length === 0, (r.data?.blockIds || []).join(','))
}

/* ---------- 4. stat 页长数字不折行 ---------- */
{
  const r = await tool('ppt_inspect', { slide: 2 })
  check('stat 页 0 问题（长数字自选字号）', /有问题 0 页/.test(r.text) && !r.text.includes('溢出'), r.text.split('\n')[0])
}

/* ---------- 5. 改稿没有 deck-rebased 假警告 ---------- */
{
  const r = await tool('ppt_edit', {
    ops: [
      { op: 'replace', id: 'p3', title: '这一版修了什么（已改）', text: '- 文字与样式分开比较 | 只换颜色不再报「文字不一致」' },
      { op: 'replace', id: 'p1', text: 'subtitle: 改过的副标题\nkicker: 修复验收\nfoot: 2026-11-10' },
    ],
  })
  const kinds = (r.data?.findings || []).map((f) => f.kind)
  check('改稿成功且无 deck-rebased 假警告', r.data?.ok === true && !kinds.includes('deck-rebased'), `findings=${JSON.stringify(kinds)}`)
}

/* ---------- 6. 元素级拖动 → 贴边不误报（2.5.54） ---------- */
{
  const el = await tool('ppt_element', {
    action: 'update', slide: 0, element_id: 'lt_cover_sub_0', props: { left: 107, width: 880 },
  })
  const deck = await tool('ppt_get_deck', { detailed: true })
  const moved = /lt_cover_sub_0 \(107,/.test(String(deck.text || ''))
  const inspected = await tool('ppt_inspect', { slide: 1 })
  check('拖动副标题框(107/880)后：位置生效且不误报贴边', el.text.includes('已') && moved && !inspected.text.includes('贴边'),
    `moved=${moved} inspect=${inspected.text.split('\n')[0]}`)
}

/* ---------- 7. 审计 / 截图 / 导出（在稿件状态下） ---------- */
{
  const audit = await tool('ppt_audit', {})
  check('审计 pass、无 blocking', audit.data?.pass === true && (audit.data?.blocking || []).length === 0,
    `score=${audit.data?.score} issues=${(audit.data?.issues || []).length}`)

  const shot = await tool('ppt_screenshot', { slide: 2 })
  const ok = !!shot.image && shot.image.mimeType === 'image/png' && shot.image.data.length > 10000
  check('离线截图返回 PNG', ok, `ms=${shot.ms} ${shot.image ? Math.round(shot.image.data.length / 1024) + 'KB' : '无图'}`)
  if (ok) writeFileSync(`${process.env.TEMP}\\ppt-e2e-page2.png`, Buffer.from(shot.image.data, 'base64'))

  const exp = await tool('ppt_export_pptx', { path: process.env.TEMP, file_name: 'e2e-verify-2.5.56' })
  check('导出 PPTX：0 跳过/0 近似', exp.data?.ok === true && exp.data?.stats?.skipped === 0 && exp.data?.stats?.approximated === 0,
    `bytes=${exp.data?.bytes} elements=${exp.data?.stats?.elements}`)
}

/* ---------- 8. 只换底色：报告 style-changed，且卡片/文字不会同色 ---------- */
{
  const recolor = await tool('ppt_recolor', { background: '#ffffff' })
  check('recolor 回执正常', /已/.test(recolor.text), recolor.text.slice(0, 40))

  const outline = await tool('ppt_outline', { withSource: false })
  check('只换底色 → inSync=false 且 reason=style-changed',
    outline.data?.inSync === false && outline.data?.drift?.reason === 'style-changed',
    `reason=${outline.data?.drift?.reason} ${outline.data?.drift?.expectedBackground}→${outline.data?.drift?.actualBackground}`)

  const audit = await tool('ppt_audit', {})
  check('换浅底后审计仍 pass（卡片用表面色，不再同色叠字）',
    audit.data?.pass === true && (audit.data?.issues || []).length === 0,
    `score=${audit.data?.score} issues=${(audit.data?.issues || []).map((i) => i.code).join(',')}`)
}

/* ---------- 9. 画布改过配色后再写稿：如实报 deck-rebased 并回到稿件配色 ---------- */
{
  const r = await tool('ppt_edit', { ops: [{ op: 'replace', id: 'p3', title: '要点（再改）', text: '- 换底色后再写稿 | 应如实提示 deck-rebased' }] })
  const kinds = (r.data?.findings || []).map((f) => f.kind)
  check('画布配色被改后写稿 → 报 deck-rebased', kinds.includes('deck-rebased'), JSON.stringify(kinds))

  const outline = await tool('ppt_outline', { withSource: false })
  check('写稿后回到 inSync（配色已按稿件重建）', outline.data?.inSync === true, `drift=${JSON.stringify(outline.data?.drift || null)}`)
}

/* ---------- 10. 错误路径 ---------- */
{
  const bad = await tool('ppt_inspect', { slide: 99 })
  check('越界页号给出可读错误', /页号越界/.test(bad.text), bad.text.slice(0, 60))

  const edit = await tool('ppt_edit', { ops: [{ op: 'replace', id: 'nope', text: 'x' }] })
  check('不存在的块 id → edit-block-not-found', (edit.data?.findings || []).some((f) => f.kind === 'edit-block-not-found'),
    JSON.stringify((edit.data?.findings || []).map((f) => f.kind)))
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
if (failed.length) {
  console.log('失败项：')
  for (const f of failed) console.log(' -', f.name, f.detail)
  process.exitCode = 1
}
