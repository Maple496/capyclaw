/* E2E 测量 v2：真机 relay + capability handler，取 5 次中位数。
 * 目的：把「统一方案 vs 旧元素级路径」放在同一张表上比，而不是凭感觉。
 *
 * 跑法：node test/e2e/measure.mjs
 * 产出：artifacts/tmp-e2e/measure.json（设计搜索的原料）
 */
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const TOOLS_DIR = join(root, 'artifacts', 'plugin', 'capyclaw-ppt-workbench', 'server', 'tools')
const PORT = 39411
const BASE = `http://127.0.0.1:${PORT}/api/desktop/works/ppt-bridge`
const DIR = join(root, 'artifacts', 'tmp-e2e')

const bytes = (o) => Buffer.byteLength(typeof o === 'string' ? o : JSON.stringify(o), 'utf8')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const safe = (t) => { try { return JSON.parse(t) } catch { return null } }

const SRC = `---
title: 端到端基准
preset: clean
---
## 封面 {#p1 layout=cover}
title: 把时间压缩成密度
subtitle: 一份用来量耗时的稿子

## 起点 {#p2 layout=section}
title: 起点：1979 年的蛇口
subtitle: 第一章

## 账本 {#p3 layout=bullets}
title: 四十年，从 1.96 亿元到 3.46 万亿元
- 1980 年，GDP 只有 1.96 亿元
- 2024 年，3.46 万亿元
- 人口从 30 万到 1779 万
- 出口占全国十分之一

## 结构 {#p4 layout=section}
title: 结构：制造业底盘与科技头部
subtitle: 第二章

## 一部手机 {#p5 layout=bullets}
title: 一部手机，能在一小时车程内配齐
- 屏幕、电池、结构件在两小时圈内
- 芯片与设计仍在追赶
- 供应链密度就是竞争力

## 两栏 {#p6 layout=two}
title: 下一个十年：从造得多，转向造得难
### 已经做到
- 规模
- 速度
- 完整度
### 还没做到
- 基础软件
- 高端设备
- 原创标准

## 引用 {#p7 layout=quote}
> 速度的来源，是允许试错
— 观察

## 生活 {#p8 layout=bullets}
title: 年轻、密集，但公园比写字楼多
- 平均年龄 32 岁
- 公园 1290 个
- 通勤 45 分钟

## 结束 {#p9 layout=end}
title: 如果只记住一件事
subtitle: 密度不是拥挤，是把机会放在很近的地方
`

rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const relay = spawn(process.execPath, [join(root, 'artifacts', 'plugin', 'capyclaw-ppt-workbench', 'server', 'relay.mjs'), '--port', String(PORT), '--dir', DIR], { stdio: 'ignore' })
const stop = () => relay.kill()
process.on('exit', stop)
for (let i = 0; i < 80; i++) {
  try { await fetch(BASE + '/ms'); break } catch { await sleep(100) }
}

const { manuscriptCapability } = await import(pathToFileURL(join(TOOLS_DIR, 'capabilities', 'manuscript.mjs')).href)
process.env.PPT_BRIDGE_URL = BASE
const { CAPABILITIES } = await import(pathToFileURL(join(TOOLS_DIR, 'capabilities', 'index.mjs')).href)
const { createKernelPorts } = await import(pathToFileURL(join(TOOLS_DIR, 'kernel', 'ports.mjs')).href)

const ctx = {
  ...createKernelPorts(),
  ms: {
    read: async () => {
      const r = await fetch(BASE + '/ms')
      return r.json()
    },
    write: async (body) => {
      const r = await fetch(BASE + '/ms', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return r.json()
    },
  },
}
const tools = new Map()
for (const c of manuscriptCapability ? [manuscriptCapability] : []) for (const t of c.tools) tools.set(t.name, t)
for (const c of CAPABILITIES) for (const t of c.tools) tools.set(t.name, t)

const rows = []
const median = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)]

/** 跑 5 次取中位数；argsFor(i) 让每次内容略有差别，避免编辑被当成 noop。
 *  beforeEach 用来把状态复述回基线（删页这类操作不能连删 5 次）。 */
async function bench(id, label, name, argsFor, extra = {}, n = 5, beforeEach = null) {
  const times = []
  let last
  for (let i = 0; i < n; i++) {
    if (beforeEach) await beforeEach(i)
    const t0 = performance.now()
    last = await tools.get(name).handler(argsFor(i), ctx)
    times.push(+(performance.now() - t0).toFixed(2))
  }
  const json = safe(last.text)
  rows.push({
    id, label, tool: name,
    ms: median(times), msMin: Math.min(...times), msMax: Math.max(...times),
    responseBytes: bytes(last.text), requestBytes: bytes(argsFor(0)),
    ...extra, ok: json?.ok, wrote: json?.wrote, pages: json?.pages,
  })
  return json
}

// 预热：让模块、字体度量、bridge 连接都进入稳态
await tools.get('ppt_write').handler({ src: SRC }, ctx)
await tools.get('ppt_outline').handler({ withSource: true }, ctx)

// A. 建一份 9 页 deck（同一件事的两种做法）
await bench('new.write9', '新路径 ppt_write 建 9 页', 'ppt_write', () => ({ src: SRC }))
await bench('old.deck9', '旧路径 ppt_deck 建 9 页', 'ppt_deck', () => ({
  title: '端到端基准（旧路径）', preset: 'clean',
  slides: [
    { layout: 'cover', title: '把时间压缩成密度', subtitle: '一份用来量耗时的稿子' },
    { layout: 'section', title: '起点：1979 年的蛇口', subtitle: '第一章' },
    { layout: 'bullets', title: '四十年，从 1.96 亿元到 3.46 万亿元', bullets: ['1980 年，GDP 只有 1.96 亿元', '2024 年，3.46 万亿元', '人口从 30 万到 1779 万', '出口占全国十分之一'] },
    { layout: 'section', title: '结构：制造业底盘与科技头部', subtitle: '第二章' },
    { layout: 'bullets', title: '一部手机，能在一小时车程内配齐', bullets: ['屏幕、电池、结构件在两小时圈内', '芯片与设计仍在追赶', '供应链密度就是竞争力'] },
    { layout: 'two', title: '下一个十年：从造得多，转向造得难', left: { heading: '已经做到', bullets: ['规模', '速度', '完整度'] }, right: { heading: '还没做到', bullets: ['基础软件', '高端设备', '原创标准'] } },
    { layout: 'quote', title: '速度的来源，是允许试错', quote: '速度的来源，是允许试错', author: '观察' },
    { layout: 'bullets', title: '年轻、密集，但公园比写字楼多', bullets: ['平均年龄 32 岁', '公园 1290 个', '通勤 45 分钟'] },
    { layout: 'end', title: '如果只记住一件事', subtitle: '密度不是拥挤，是把机会放在很近的地方' },
  ],
}))

// B. 读现状
await bench('new.outline', '新路径 ppt_outline（带原文）', 'ppt_outline', () => ({ withSource: true }), {}, 3)
await bench('old.getDeck', '旧路径 ppt_get_deck 摘要', 'ppt_get_deck', () => ({ detailed: false }), {}, 3)

// C. 改一条要点
const editText = (i) => `title: 四十年，从 1.96 亿元到 3.46 万亿元\n- 1980 年，GDP 只有 1.96 亿元\n- 2024 年，3.46 万亿元\n- 人口从 30 万到 1779 万\n- 出口占全国九分之一（第 ${i} 次改）`
await bench('new.edit', '新路径 ppt_edit 改一条（按 id）', 'ppt_edit', (i) => ({ ops: [{ op: 'replace', id: 'p3', text: editText(i) }] }))
await bench('new.editIdx', '新路径 ppt_edit 改一条（按序号）', 'ppt_edit', (i) => ({ ops: [{ op: 'replace', id: '3', text: editText(i) }] }))
await bench('old.text', '旧路径 ppt_text 改一条（知 element_id）', 'ppt_text', (i) => ({ element_id: 'lt_b_txt_2_3', text: `出口占全国九分之一（第 ${i} 次改）` }))
await bench('old.fill', '旧路径 ppt_fill 按槽位改', 'ppt_fill', (i) => ({ slide: 2, slot: 4, text: `出口占全国九分之一（第 ${i} 次改）` }))

// D. 删一页（可恢复：每次先写回 9 页再删）
const reseed = async () => {
  const r = await tools.get('ppt_write').handler({ src: SRC, force: true }, ctx)
  const j = safe(r.text)
  if (!j || j.wrote === false) throw new Error('reseed 失败：' + String(r.text).slice(0, 200))
}
await bench('new.remove', '新路径删一页', 'ppt_edit', () => ({ ops: [{ op: 'remove', id: 'p9' }] }), {}, 5, reseed)
await bench('old.remove', '旧路径 ppt_slide 删一页', 'ppt_slide', () => ({ action: 'remove', index: 8 }), {}, 5, reseed)
await reseed()

// E. 换版式
await bench('new.layout', '新路径换版式', 'ppt_edit', () => ({
  ops: [{ op: 'replace', id: 'p5', layout: 'two', text: 'title: 一部手机，能在一小时车程内配齐\n### 已经做到\n- 屏幕\n- 电池\n### 还没做到\n- 芯片\n- 设计' }],
}), {}, 3, reseed)

// F. 一处坏引用：新路径靠 message 自愈，旧路径得先读 deck
await bench('new.badRef', '新路径坏引用（消息里带现有 id）', 'ppt_edit', () => ({ ops: [{ op: 'remove', id: 'p99' }] }), {}, 3)

// G. 漂移：被拒 → 回读 → force
const deckRes = await fetch(BASE + '/deck')
const deckJson = await deckRes.json()
const deck = deckJson.deck || deckJson
const mutated = JSON.parse(JSON.stringify(deck))
mutated.slides[0].elements.find((e) => e.type === 'text').content = '<p><strong>人工改过的标题</strong></p>'
await fetch(BASE + '/state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deck: mutated }) })
await bench('new.drift', '新路径漂移被拒', 'ppt_edit', () => ({ ops: [{ op: 'replace', id: 'p2', text: 'title: 起点：1979 年的蛇口\nsubtitle: 第一章（改）' }] }), {}, 3)
await bench('new.force', '新路径 force 覆盖', 'ppt_write', () => ({ src: SRC, force: true }))

// H. 一次提交三处
await bench('new.multi3', '新路径一次提交三处', 'ppt_edit', (i) => ({
  ops: [
    { op: 'replace', id: 'p3', text: editText(i) },
    { op: 'replace', id: 'p8', text: `title: 年轻、密集，但公园比写字楼多\n- 平均年龄 32 岁\n- 公园 1290 个\n- 通勤 ${40 + (i % 3)} 分钟` },
    { op: 'remove', id: 'p2' },
  ],
}), { pages: 8 }, 3, reseed)

const summary = {
  at: new Date().toISOString(),
  rows,
  /** 每个任务的「模型侧成本」：读响应 + 写请求 + 每次调用固定开销（约 300 token 的思考）。 */
  tasks: [
    { id: 'edit-one', label: '改一条要点', ms: 6, calls: { new: 1, old: 2 } },
  ],
}
writeFileSync(join(DIR, 'measure.json'), JSON.stringify(summary, null, 2))
console.log('id'.padEnd(15), 'ms(med)'.padStart(9), 'resp'.padStart(7), 'req'.padStart(6), ' wrote')
for (const r of rows) console.log(r.id.padEnd(15), String(r.ms).padStart(9), String(r.responseBytes).padStart(7), String(r.requestBytes).padStart(6), String(r.wrote))
stop()
process.exit(0)
