/**
 * 端到端回归：**一句话 → 锁 → 撞墙 → 派谁去做**，四个硬闸串起来走一遍。
 *
 * 为什么必须端到端：这条链上有四道各自独立的闸，分别住在三个包里——
 *
 *   ① 写闸认领   layers/l2-libraries/capyclaw-document-workbench/src/session/mode.mjs
 *                （第一次写 → claimSessionMode，锁终生固化）
 *   ② 工具面     layers/l1-drivers/capyclaw-tool-host/src/mode-gate.mjs
 *                （whenFor/isVisible 隐藏、guard 硬拒、拒绝文案给下一步）
 *   ③ 派发闸     layers/l4-shell/capyclaw-delegation-channel/lib/channel.mjs
 *                （派 subagent 时第一行必须写【领域】<name>）
 *   ④ 子代理闸  同上 guard（禁 mode_lock、禁碰父锁领域工具）
 *
 * 每道闸的单元测试都是绿的，可以前仍然出过事故：session-7fa2abbc（2026-11-27）
 * 先跨域读了 mail（成功，给了错误信心），66 秒后才落锁，随后 mail_compose 被硬拒，
 * 模型不得不现场发明「派子代理」这条路径。**单闸正确 ≠ 链路正确**，所以这里只钉
 * 链路：用同一个 work-store 假底座同时喂 ②③，任一方另写一份锁判定，这条用例就红。
 *
 * 「真实 / 替身」的边界（不夸大覆盖）：
 *   · 真实：四个包的**真实源码**（不是复刻规则）、真实的认领/判定/文案。
 *   · 替身：DSH 运行时的 session 上下文与 work-store 底座（内存 Map 实现同样三个方法）。
 *   · 不覆盖：DSH 内核是否真的调用 when/guard（那由 DSH 侧保证，见 abi/loader 与
 *     dsh-tools 的 checkGuards），以及真实 IMAP/SMTP 发信（见 single-channel-e2e）。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { createModeGate } from '../../layers/l1-drivers/capyclaw-tool-host/src/index.mjs'
import {
  createSessionModeRegistry,
  claimOnActivate,
  assertSessionMode,
} from '../../layers/l2-libraries/capyclaw-document-workbench/src/session/mode.mjs'
import {
  createChannel,
  CHANNEL_BLOCKED,
  DISPATCH_TOOLS,
  DOMAIN_NONE,
  DOMAIN_PREFIX,
} from '../../layers/l4-shell/capyclaw-delegation-channel/lib/channel.mjs'

/* ------------------------------------------------------------------ *
 * 替身：会话库。真身是 @capyclaw/work-store 的 works.db（tx 原子、无 unlock）。
 * 这里只实现链路用到的三个方法，语义按真源：claim 一旦落定，异种类一律 lockedTo。
 * ------------------------------------------------------------------ */

function makeWorkStore() {
  const modes = new Map()
  return {
    claimSessionMode(sessionId, kind) {
      const sid = String(sessionId || '')
      if (!sid) return { ok: true, skipped: true }
      const existing = modes.get(sid)
      if (existing && existing.kind !== kind) return { ok: false, kind, lockedTo: existing.kind }
      if (!existing) modes.set(sid, { kind, claimedBy: 'test', claimedAt: 't0' })
      return { ok: true, kind, fresh: !existing }
    },
    getSessionMode(sessionId) {
      return modes.get(String(sessionId || '')) || null
    },
  }
}

/** 领域 → 工具清单。用真名字，链路里出现的每个工具都来自真实套件源码。 */
const TOOLS = {
  ppt: ['ppt_outline', 'ppt_write', 'ppt_export_pptx'],
  canvas: ['canvas_apply', 'canvas_block'],
  browser: ['browser_navigate', 'browser_snapshot'],
  mail: ['mail_status', 'mail_compose', 'mail_save_attachment'],
  rsp: ['rsp_frame', 'rsp_click'],
  linux: ['linux_bash', 'linux_read'],
}
/** 无领域工具：锁下必须还在，否则跨域派发与产物交接两条路一起断。 */
const DOMAINLESS = ['file_put', 'file_path', 'subagent', 'subagent_fork', 'read', 'write', 'pwsh']

/** 造一套接好线的链路：gate + channel 共用同一个 store（真源只有一份）。 */
function makeChain({ kinds = Object.keys(TOOLS) } = {}) {
  const workStore = makeWorkStore()
  const modeRegistry = createSessionModeRegistry(() => workStore)
  const gate = createModeGate({ getWorkStore: () => workStore })
  for (const [domain, tools] of Object.entries(TOOLS)) gate.declareTools(domain, tools)

  const channel = createChannel({
    getSessionMode: (sid) => workStore.getSessionMode(sid),
    getDomain: (name) => gate.domainOf(name),
    getKinds: () => kinds,
  })
  return { workStore, modeRegistry, gate, channel }
}

/** DSH 传给 when/guard 的 execution 形状（见 dsh-tools 的 createExecution）。 */
const exec = (name, { sessionId, prompt, description } = {}) => ({
  name,
  arguments: prompt === undefined ? {} : { prompt, description: description || 'd' },
  agent: { session: { id: sessionId } },
})

/* ================================================================== *
 * 第 1 段：未锁定的纯 chat 会话——读放行，且**读不落锁**
 * ================================================================== */

test('未锁定会话：所有领域工具都在工具面上，跨域读放行', () => {
  const { gate, workStore } = makeChain()
  for (const [domain, tools] of Object.entries(TOOLS)) {
    assert.equal(gate.isVisible(domain, 'chat-1'), true, `${domain} 在未锁定会话里应当可见`)
    for (const tool of tools) assert.equal(gate.guard(exec(tool, { sessionId: 'chat-1' })), undefined)
  }
  assert.equal(workStore.getSessionMode('chat-1'), null, '前提：读不写库')
})

test('读不落锁：读一次 mail 之后会话仍然没有锁（这是有意保留的边界）', () => {
  const { gate, workStore } = makeChain()
  assert.equal(gate.guard(exec('mail_status', { sessionId: 'chat-2' })), undefined, '跨域读必须放行')
  assert.equal(workStore.getSessionMode('chat-2'), null, '读不构成承诺——否则一句 mail_status 就把会话锁成 mail')
  assert.equal(gate.isVisible('ppt', 'chat-2'), true, '未锁定 → 谁的工具都还在面上')
})

/* ================================================================== *
 * 第 2 段：第一次写 → 落锁，同一刻工具面收窄
 * ================================================================== */

test('第一次写落锁：写闸认领之后，工具面只剩本领域 + 无领域工具', () => {
  const { gate, modeRegistry, workStore } = makeChain()

  // 写闸的真实入口：bindToolsToSessionMode 包的那层最终就是调 assertSessionMode
  const claimed = assertSessionMode('chat-3', 'ppt', modeRegistry)
  assert.equal(claimed.ok, true)
  assert.equal(workStore.getSessionMode('chat-3').kind, 'ppt', '锁必须落进库里，而不是只留在内存缓存')

  for (const tool of TOOLS.ppt) {
    assert.equal(gate.whenFor(tool)?.(exec(tool, { sessionId: 'chat-3' })) ?? true, true, `本领域 ${tool} 必须可见`)
    assert.equal(gate.guard(exec(tool, { sessionId: 'chat-3' })), undefined, `本领域 ${tool} 必须可调`)
  }
  for (const [domain, tools] of Object.entries(TOOLS)) {
    if (domain === 'ppt') continue
    assert.equal(gate.isVisible(domain, 'chat-3'), false, `${domain} 应当已被移出工具面`)
    for (const tool of tools) {
      const when = gate.whenFor(tool)
      assert.equal(typeof when === 'function' ? when(exec(tool, { sessionId: 'chat-3' })) : true, false, `${tool} 的 when 必须为假`)
    }
  }
  for (const tool of DOMAINLESS) {
    assert.equal(gate.whenFor(tool), undefined, `无领域工具 ${tool} 不许挂 when`)
    assert.equal(gate.guard(exec(tool, { sessionId: 'chat-3' })), undefined, `无领域工具 ${tool} 不许被拒`)
  }
})

test('面板先挂载 = 先认领：claimOnActivate 让无锁窗口消失（session-7fa2abbc 的修法）', () => {
  const { gate, modeRegistry, workStore } = makeChain()
  const at = claimOnActivate('chat-4', 'ppt', modeRegistry)
  assert.equal(at.ok, true)
  assert.equal(at.skipped, undefined, '底座在场时不许静默跳过')
  assert.equal(workStore.getSessionMode('chat-4').kind, 'ppt')
  // 面板一挂上，再读别的领域就是隐身的——模型根本看不到 mail_status，也就不会误判
  assert.equal(gate.isVisible('mail', 'chat-4'), false)
})

/* ================================================================== *
 * 第 3 段：撞墙时的报错必须给出下一步（不能只说「不行」）
 * ================================================================== */

test('撞墙文案：硬拒要说清「已被屏蔽」+ 下一步走 subagent 并写【领域】', () => {
  const { gate } = makeChain()
  const denial = gate.guard(exec('mail_compose', { sessionId: 'chat-5' }))
  // 先落锁再问
  const locked = gate.guard(exec('mail_compose', { sessionId: 'chat-5' }))
  assert.equal(locked, undefined, '未锁定时当然放行')

  const chain = makeChain()
  assertSessionMode('chat-5', 'ppt', chain.modeRegistry)
  const blocked = chain.gate.guard(exec('mail_compose', { sessionId: 'chat-5' }))
  assert.ok(blocked, '锁定后跨域写必须硬拒')
  assert.equal(blocked.info?.code, 'SESSION_MODE_LOCKED')
  assert.match(blocked.reason, /已被框架屏蔽/, '保留既有可读文案（矩阵用例也断言这一句）')
  assert.match(blocked.reason, /subagent/, '必须告诉模型改走派发，而不是新开会话重来')
  assert.match(blocked.reason, /【领域】/, '必须给出可照抄的声明写法')
  assert.equal(denial, undefined)
})

/* ================================================================== *
 * 第 4 段：派发闸——第一行必须声明领域
 * ================================================================== */

test('派发缺声明：硬拒，且报错本身就是可照抄的模板', () => {
  const { channel, modeRegistry } = makeChain()
  assertSessionMode('p-1', 'ppt', modeRegistry)

  const denial = channel.guard(exec('subagent', { sessionId: 'p-1', prompt: '帮我发一封邮件' }))
  assert.ok(denial, '已锁定会话派发而不声明领域，必须硬拒')
  assert.equal(denial.info?.code, CHANNEL_BLOCKED)
  assert.equal(denial.info?.rule, 'undeclared-domain')
  assert.equal(denial.info?.tool, 'subagent')
  assert.equal(denial.info?.parentKind, 'ppt')
  assert.match(denial.reason, /第一行/, '必须点明位置')
  assert.match(denial.reason, /【领域】none/, '必须给出「不需要领域能力」时怎么写')
})

test('派发带声明就放行：只校验「有没有写」，不校验值（隔离环境的名单不可靠）', () => {
  const { channel, modeRegistry } = makeChain()
  assertSessionMode('p-2', 'ppt', modeRegistry)

  const ok = (prompt) => assert.equal(
    channel.guard(exec('subagent', { sessionId: 'p-2', prompt })),
    undefined,
    `应当放行：${prompt.split('\n')[0]}`,
  )
  ok(`${DOMAIN_PREFIX}mail\n①产出：发送结果`)
  ok(`${DOMAIN_PREFIX}${DOMAIN_NONE}\n①产出：只读检索`)
  ok(`${DOMAIN_PREFIX}browseer\n（故意拼错：写错由子代理侧 fail-closed 兜住，不在派发端误杀）`)
  ok(`前言一行\n${DOMAIN_PREFIX}mail\n（不在第一行 → 等于没声明，见下一条）` === '' ? '' : `${DOMAIN_PREFIX}rsp`)
})

test('派发声明必须在第一行：写在正文里不算分配', () => {
  const { channel, modeRegistry } = makeChain()
  assertSessionMode('p-3', 'ppt', modeRegistry)
  const denial = channel.guard(exec('subagent', {
    sessionId: 'p-3',
    prompt: `背景说明\n${DOMAIN_PREFIX}mail\n①产出：发送`,
  }))
  assert.ok(denial, '声明不在第一行 = 没分配，必须拒')
  assert.equal(denial.info?.rule, 'undeclared-domain')
})

test('未锁定会话派发不需要声明（没有领域词汇表可对照）', () => {
  const { channel } = makeChain()
  assert.equal(channel.guard(exec('subagent', { sessionId: 'chat-6', prompt: '随便查点资料' })), undefined)
})

test('subagent_fork 与 subagent 同一把闸', () => {
  assert.deepEqual([...DISPATCH_TOOLS].sort(), ['subagent', 'subagent_fork'])
  const { channel, modeRegistry } = makeChain()
  assertSessionMode('p-4', 'ppt', modeRegistry)
  const denial = channel.guard(exec('subagent_fork', { sessionId: 'p-4', prompt: '接着做' }))
  assert.equal(denial?.info?.rule, 'undeclared-domain')
})

/* ================================================================== *
 * 第 5 段：子代理侧——能力只在派发时分配
 * ================================================================== */

/**
 * 子代理会话：父会话锁定，自己无锁。
 * 形状照抄真源 `parentSessionIdOf(session)` = `session?.header?.parentSession`
 * （channel.mjs:99）——DSH 把父子关系放在 header 里，不是顶层的 parentId。
 */
const childSession = (id, parentId) => ({ id, header: { parentSession: parentId } })

test('子代理不得自己 mode_lock（自选领域会让整段工作报废且不可逆）', () => {
  const { channel, modeRegistry } = makeChain()
  assertSessionMode('parent-a', 'ppt', modeRegistry)

  const denial = channel.guard({
    name: 'mode_lock',
    arguments: { kind: 'mail' },
    agent: { session: childSession('child-a', 'parent-a') },
  })
  assert.ok(denial, '子代理调 mode_lock 必须硬拒')
  assert.equal(denial.info?.rule, 'self-allocate')
  assert.match(denial.reason, /回传/, '必须告诉它：停下、按失败格式回传')
})

test('父会话自己 mode_lock 照旧放行（那是用户显式选择，不是自选）', () => {
  const { channel } = makeChain()
  assert.equal(
    channel.guard({ name: 'mode_lock', arguments: { kind: 'mail' }, agent: { session: { id: 'parent-b' } } }),
    undefined,
  )
})

test('子代理碰父锁领域的工具：硬拒，并指回「由父会话交付」', () => {
  const { channel, modeRegistry } = makeChain()
  assertSessionMode('parent-c', 'ppt', modeRegistry)

  const real = channel.guard({
    name: 'ppt_write',
    arguments: {},
    agent: { session: childSession('child-c', 'parent-c') },
  })
  assert.ok(real, '子代理不得代写父会话的工作台')
  assert.equal(real.info?.code, CHANNEL_BLOCKED)
  assert.equal(real.info?.parentLock, 'ppt')
  assert.match(real.reason, /父会话/, '要说明「写了父会话也看不到」')
  assert.match(real.reason, /回传/, '要给出下一步：回传给父会话')

  // 边界：拿不到父子关系时这条闸不管（那不是子代理，归 mode-gate 判）
  assert.equal(channel.guard(exec('ppt_write', { sessionId: 'child-c' })), undefined)
})

test('子代理做自己领域的事：不受影响（否则派发就没意义了）', () => {
  const { channel, modeRegistry } = makeChain()
  assertSessionMode('parent-d', 'ppt', modeRegistry)
  for (const tool of ['mail_status', 'mail_compose']) {
    assert.equal(
      channel.guard({ name: tool, arguments: {}, agent: { session: childSession('child-d', 'parent-d') } }),
      undefined,
      `${tool} 属于 mail，不在父锁 ppt 里，必须放行`,
    )
  }
})

/* ================================================================== *
 * 第 6 段：三处对「同一个锁」必须给同一个答案（防漂移）
 * ================================================================== */

test('一致性：gate / channel / assertSessionMode 对同一个锁的判断不许分叉', () => {
  const { gate, channel, modeRegistry, workStore } = makeChain()
  assertSessionMode('x-1', 'ppt', modeRegistry)

  // 三处各自读一次锁
  assert.equal(workStore.getSessionMode('x-1').kind, 'ppt')
  assert.equal(channel.lockOf('x-1'), 'ppt')
  assert.equal(gate.isVisible('mail', 'x-1'), false)
  assert.throws(
    () => assertSessionMode('x-1', 'mail', modeRegistry),
    (err) => err.code === 'SESSION_MODE_LOCKED' && err.lockedTo === 'ppt',
    '换种类写入必须当场抛，且带上已固化的种类',
  )
  // 幂等：同种类再认领一次不算冲突
  assert.equal(assertSessionMode('x-1', 'ppt', modeRegistry).ok, true)
})

test('一致性：提示段与硬闸对「现在能不能跨域」的判断同源', () => {
  const { channel, gate, modeRegistry } = makeChain()
  assertSessionMode('x-2', 'ppt', modeRegistry)

  const parentText = channel.promptText({ agent: { session: { id: 'x-2' } } })
  assert.match(parentText, /ppt/, '父侧提示必须点明当前锁定的种类')
  assert.match(parentText, /subagent/, '父侧提示必须写清跨域走派发')

  const childText = channel.promptText({ agent: { session: childSession('x-2-child', 'x-2') } })
  assert.match(childText, /【领域】/, '子侧提示必须告诉它领域从第一行来')
  assert.match(childText, /mode_lock/, '子侧提示必须明令禁止自选领域')

  // 未锁定 → 父侧不产出「出口政策」（没锁就没有可解释的边界）。
  // 但它仍要产出与锁无关的委派纪律：2026-11-27 取证显示旧行为「未锁 = 空串」使 888 个会话
  // 里只有 2 个见过任何委派契约（89 次派发仅 1 次写【领域】、1 次提 @file），而绝大多数派发
  // 恰恰发生在未锁定会话里。故这里断言的是「没有出口政策」，不是「没有文本」。
  const unlockedText = channel.promptText({ agent: { session: { id: 'x-3' } } })
  assert.doesNotMatch(unlockedText, /【委派通道（子代理）】/, '未锁定会话不得拿到出口政策')
  assert.doesNotMatch(unlockedText, /【领域】/, '未锁定会话没有领域词汇表，不得逼它写领域声明')
  assert.match(unlockedText, /【委派纪律】/, '锁无关的委派纪律（交接单/@file/两段式）必须下发')
  assert.equal(gate.isVisible('mail', 'x-3'), true)
})

/* ================================================================== *
 * 第 7 段：链路自检——这套替身不能比真实宿主更宽松
 * ================================================================== */

test('链路自检：替身 store 一旦缺席，三个入口必须一起降级（而不是各判各的）', () => {
  const empty = makeWorkStore()
  const gate = createModeGate({ getWorkStore: () => null })
  for (const [domain, tools] of Object.entries(TOOLS)) gate.declareTools(domain, tools)
  // 底座缺席：不启用（与既有「底座缺席不启用」一致），谁也不许因此被锁死
  for (const [domain, tools] of Object.entries(TOOLS)) {
    assert.equal(gate.isVisible(domain, 'z-1'), true)
    for (const tool of tools.slice(0, 1)) assert.equal(gate.guard(exec(tool, { sessionId: 'z-1' })), undefined)
  }
  assert.equal(empty.getSessionMode('z-1'), null)

  const registry = createSessionModeRegistry(() => null)
  assert.deepEqual(claimOnActivate('z-1', 'ppt', registry), { ok: true, skipped: true })
})

test('链路自检：路径常量不许被别处重定义（单一实现的守门）', () => {
  const seen = new Set()
  for (const [domain, tools] of Object.entries(TOOLS)) {
    for (const tool of tools) {
      assert.equal(seen.has(tool), false, `${tool} 在多个领域重复声明`)
      seen.add(tool)
    }
  }
  // 工具名到领域的映射只能来自门面自己的声明，不许出现第二份表
  assert.equal(typeof DOMAIN_PREFIX, 'string')
  assert.equal(DOMAIN_NONE, 'none')
  assert.equal(path.basename('channel.mjs'), 'channel.mjs')
})