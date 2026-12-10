/**
 * 工具路由矩阵：把「锁定某个领域后，工具面是否只剩该领域 + 无领域工具」
 * 这件事，对**真实工具清单**逐条算一遍，而不是抽查几个名字。
 *
 * 为什么要有这个用例：
 *   模式锁的价值全在「不该出现的东西真的不出现」。历史事故里（2026-11-27）
 *   会话锁在 ppt，18 个 browser_* 却因为 context 形状变化被判成「未锁定」而回到
 *   工具面——抽查几个工具名是发现不了的，必须穷举。
 *
 * 覆盖三个入口（三者任一失效都算路由错误）：
 *   whenFor(name) → DSH 的 when 条件（工具面可见性）
 *   guard(exec)   → 分发层硬拒（兜底，模型绕过 when 也没用）
 *   isVisible()   → 提示段落与描述符过滤用的判定
 *
 * 工具清单从源码抽取，不写死：新加一个工具却忘了声明领域，这里会红。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createModeGate } from '../../layers/l1-drivers/capyclaw-tool-host/src/index.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 领域 → 抽取来源（目录 + 工具名前缀）。prefix 与目录名不一定相同（unkernel 出 linux_*）。 */
const DOMAINS = [
  { kind: 'browser', prefix: 'browser', dir: 'layers/l3-suites/browser' },
  { kind: 'canvas', prefix: 'canvas', dir: 'layers/l3-suites/canvas' },
  { kind: 'ppt', prefix: 'ppt', dir: 'layers/l3-suites/ppt' },
  { kind: 'mail', prefix: 'mail', dir: 'layers/l3-suites/mail' },
  { kind: 'rsp', prefix: 'rsp', dir: 'layers/l3-suites/rsp' },
  { kind: 'linux', prefix: 'linux', dir: 'layers/l3-suites/unkernel' },
  // 文件中心（file_*）**故意不在这里**：它不带领域、不受锁管辖。
  // 见 layers/l4-shell/capyclaw-file-center/lib/host.mjs:87 —— 直接 tools.register(tool)，
  // 既不挂 when 也不进 mode-gate。锁在 ppt 的会话必须还能 file_put 交接产物，
  // 一旦把 file_* 声明成某个领域，跨域交接这条路立刻断掉。
]

const SKIP = /[\\/](artifacts|node_modules|test|tests)[\\/]/

/** 从源码里抽出 `name: 'prefix_xxx'` 形状的工具名。 */
function toolsOf(dir, prefix) {
  const found = new Set()
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP.test(`${full}${path.sep}`)) walk(full)
        continue
      }
      if (!entry.name.endsWith('.mjs')) continue
      const text = fs.readFileSync(full, 'utf8')
      for (const match of text.matchAll(/name:\s*'([a-z][a-z0-9]+_[a-z0-9_]+)'/g)) {
        if (match[1].startsWith(`${prefix}_`)) found.add(match[1])
      }
    }
  }
  walk(path.join(ROOT, dir))
  return [...found].sort()
}

const INVENTORY = DOMAINS.map((d) => ({ ...d, tools: toolsOf(d.dir, d.prefix) }))

/** 无领域的工具：任何锁下都必须还在。少了它们，跨域派发与文件交接整条路就断了。 */
const DOMAINLESS = [
  'file_put', 'file_path', 'file_list', 'file_stat',
  'subagent', 'subagent_fork', 'send_message', 'list_agents',
  'read', 'write', 'edit', 'grep', 'glob', 'pwsh',
  'web_search', 'web_fetch', 'todo_write', 'present', 'compress', 'skill',
  'mode_lock', 'mode_status',
]

function gateWith(locked) {
  const modes = new Map()
  if (locked) modes.set('s1', { kind: locked, claimedBy: 'test', claimedAt: 't' })
  const store = {
    getSessionMode: (sid) => modes.get(String(sid)) || null,
    claimSessionMode: () => ({ ok: true }),
  }
  const gate = createModeGate({ getWorkStore: () => store })
  for (const d of INVENTORY) gate.declareTools(d.kind, d.tools)
  return gate
}

const execFor = (name) => ({ name, agent: { session: { id: 's1' } } })
const ctxFor = { agent: { session: { id: 's1' } } }

/** 判定一条 (锁, 工具) 组合是否路由正确；返回失败原因或 null。 */
function checkOne(gate, locked, kind, tool) {
  const owner = kind === 'capyclaw' ? 'capyclaw' : kind
  const shouldSee = !locked || owner === locked
  if (gate.isVisible(kind, 's1') !== shouldSee) return 'isVisible'
  const when = gate.whenFor(tool)
  if (shouldSee) {
    if (typeof when === 'function' && when(ctxFor) !== true) return 'when:应可见却不可见'
    if (gate.guard(execFor(tool))) return 'guard:应放行却拒绝'
  } else {
    if (typeof when === 'function' && when(ctxFor) !== false) return 'when:应隐藏却可见'
    const denial = gate.guard(execFor(tool))
    if (!denial) return 'guard:应拒绝却放行'
    if (denial.info?.code !== 'SESSION_MODE_LOCKED') return 'guard:错误码不是 SESSION_MODE_LOCKED'
    if (!/已被框架屏蔽/.test(denial.reason)) return 'guard:拒绝文案不可读'
  }
  return null
}

/* ---- 清单自检：抽不到工具说明抽取逻辑失效，后面的统计都不作数 ---- */

/* 每个领域只要求「至少抽到一个」：领域内的工具数会随产品收敛而变化，写死下限会在
 * 一次正当的合并之后变成假红。2026-11-30 就发生过：unkernel 把 8 个粒度工具收成
 * 一个 `linux_term_exec`（宿主进程里只有一块终端），抽取逻辑没坏，是断言太死。
 * 真正防「抽取失效」的是「0 个」与下面的总量下限——那才是逻辑坏掉时会掉的地方。 */
test('工具清单抽取：每个领域都抽到了真实工具名（抽到 0 个说明抽取失效）', () => {
  for (const d of INVENTORY) {
    assert.ok(d.tools.length >= 1, `${d.kind} 一个工具都没抽到，抽取逻辑可能失效了`)
  }
  const total = INVENTORY.reduce((sum, d) => sum + d.tools.length, 0)
  assert.ok(total >= 60, `工具总数 ${total} 偏少，抽取可能漏了目录`)
})

test('文件中心工具不带领域：锁定会话必须还能交接产物', () => {
  const fileTools = toolsOf('layers/l4-shell/capyclaw-file-center', 'file')
  assert.ok(fileTools.length >= 6, `没抽到 file_* 工具：${fileTools.join(',')}`)
  for (const locked of [...INVENTORY.map((d) => d.kind), null]) {
    const gate = gateWith(locked)
    for (const tool of fileTools) {
      assert.equal(gate.whenFor(tool), undefined, `${locked || '(未锁)'} 下 ${tool} 挂了 when —— 交接通道被锁死了`)
      assert.equal(gate.guard(execFor(tool)), undefined, `${locked || '(未锁)'} 下 ${tool} 被硬拒 —— 交接通道被锁死了`)
    }
  }
})

test('工具名不许跨领域重名（重名会让 domainOf 只能认一个）', () => {
  const seen = new Map()
  for (const d of INVENTORY) {
    for (const tool of d.tools) {
      const prev = seen.get(tool)
      assert.equal(prev, undefined, `${tool} 同时出现在 ${prev} 与 ${d.kind}`)
      seen.set(tool, d.kind)
    }
  }
})

/* ---- 矩阵本体：每个锁 × 每个工具 ---- */

test('路由矩阵：锁 K 时，只有 K 领域工具可见可调，其余领域全部隐藏且硬拒', () => {
  const rows = []
  let checked = 0
  for (const locked of [...INVENTORY.map((d) => d.kind), null]) {
    const gate = gateWith(locked)
    for (const d of INVENTORY) {
      let bad = 0
      const reasons = new Set()
      for (const tool of d.tools) {
        checked += 1
        const problem = checkOne(gate, locked, d.kind, tool)
        if (problem) { bad += 1; reasons.add(problem) }
      }
      rows.push({ locked: locked || '(未锁)', domain: d.kind, tools: d.tools.length, bad, reasons: [...reasons] })
    }
  }
  const bad = rows.filter((r) => r.bad > 0)

  // 统计表：6 个锁 + 未锁 = 7 行组，每组 6 个领域
  const table = rows
    .map((r) => `  ${String(r.locked).padEnd(9)} × ${r.domain.padEnd(9)} ${String(r.tools).padStart(3)} 个工具  ${r.bad ? `✗ ${r.bad}` : '✓'}`)
    .join('\n')
  console.log(`\n工具路由矩阵（共核对 ${checked} 条 锁×工具 组合）：\n${table}\n`)

  assert.equal(bad.length, 0, `路由错误：\n${bad.map((r) => `${r.locked}×${r.domain}: ${r.bad} 个 (${r.reasons.join('/')})`).join('\n')}`)
})

test('无领域工具在任何锁下都保留（少了它们跨域派发就断链）', () => {
  for (const locked of [...INVENTORY.map((d) => d.kind), null]) {
    const gate = gateWith(locked)
    for (const tool of DOMAINLESS) {
      assert.equal(gate.whenFor(tool), undefined, `${locked || '(未锁)'} 下 ${tool} 被挂了 when（应当恒可见）`)
      assert.equal(gate.guard(execFor(tool)), undefined, `${locked || '(未锁)'} 下 ${tool} 被硬拒了`)
    }
  }
})

test('guard 的拒绝信息带原始错误码，父会话/子会话都能按码分支', () => {
  const gate = gateWith('ppt')
  const denial = gate.guard(execFor('mail_compose'))
  assert.equal(denial.info.name, 'SessionModeLocked')
  assert.equal(denial.info.code, 'SESSION_MODE_LOCKED')
  assert.match(denial.reason, /「ppt」/)
  assert.match(denial.reason, /「mail_compose」/)
})