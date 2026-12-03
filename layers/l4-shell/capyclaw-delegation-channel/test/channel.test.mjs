import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createChannel, awarenessText, childText, unlockedText, parentSessionIdOf, sessionOf,
  CHANNEL_BLOCKED, PROMPT_SECTION, PROMPT_ORDER,
  DOMAIN_PREFIX, domainLine, declaredDomainOf,
} from '../lib/channel.mjs'

/**
 * 子代理委派通道的契约测试（策略层，纯函数）。
 *
 * 钉死的不变量：
 *   1. 锁定会话的提示必须有「出口政策」：派 subagent + 三条红线（不代写工作台、不做
 *      需确认动作、一点一次）——改之前那段文字只说「请提示用户新开会话」，模型只会拒绝；
 *   2. 子代理会话得到「子代理契约」（父会话锁没锁都给），未锁定的顶层会话得到委派纪律——
 *      2026-11-27 取证修正：旧行为「父未锁 → 空串」使 888 个会话里只有 2 个见过契约；
 *   3. 硬闸只拦一种情况：子代理调用父会话锁定领域的工具；其余一律放行
 *      （本会话自己已锁归 mode-gate，不重复判定）；
 *   4. 依赖缺席 → 降级为空操作，绝不抛错（插件可以在任何 profile 里被启用）。
 */

/* 假 work-store：会话 → 锁；记录读取次数以验证「已落定的锁会被缓存」。 */
function fakeStore(modes = {}) {
  const reads = []
  return {
    reads,
    getSessionMode(sid) {
      reads.push(String(sid))
      const kind = modes[String(sid)]
      return kind ? { kind, claimedBy: 'test', claimedAt: 't', explicit: true } : null
    },
  }
}

/* 工具 → 领域（模拟 toolHost.modeGate.domainOf；未声明的无领域工具返回 ''）。 */
const DOMAINS = {
  ppt_write: 'ppt',
  ppt_outline: 'ppt',
  browser_click: 'browser',
  mail_compose: 'mail',
  write: '',
}
const domainOf = (tool) => DOMAINS[String(tool)] || ''

const session = (id, parentSession) => ({ id, header: parentSession ? { id, parentSession } : { id } })
const promptContext = (s) => ({ agent: { session: s } })
const exec = (name, s) => ({ name, agent: { session: s } })

/* ---- 提示段：锁定会话 = 出口政策 ---- */

test('锁定会话的出口政策：明确给出 subagent 这条路，而不是让模型新开会话', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ s1: 'ppt' }).getSessionMode, getDomain: domainOf })
  const text = channel.promptText(promptContext(session('s1')))
  assert.match(text, /【委派通道（子代理）】/)
  assert.match(text, /锁定在「ppt」工作模式/)
  assert.match(text, /用 subagent 派一个子代理/)
  assert.match(text, /独立会话，不受本锁约束/)
  assert.doesNotMatch(text, /请提示用户新开会话/)
})

test('出口政策写清三条红线：不代写工作台 / 不做需确认动作 / 一点一次', () => {
  const text = awarenessText('canvas')
  assert.match(text, /红线一：子代理不得代写本工作台/)
  assert.match(text, /canvas 领域的内容随本会话绑定/)
  assert.match(text, /红线二：子代理不得做「未经用户确认」的发送、删除、下单、支付等不可逆动作/)
  assert.match(text, /先派采集\/草拟子代理把材料或草稿做好/)
  assert.match(text, /用户确认后再派一个只做这一件事的执行子代理/)
  assert.match(text, /一点一次：一个子代理只做一件事/)
})

/* 2026-12-01 实盘（session-3d3e7b5b）：父会话的系统提示里早就写着「工具面已被收窄」和红线二，
 * 仍在 step 10 直接调 mail_compose 撞锁白花一步。所以钉两条：①「面上没有别的领域」必须在开篇
 * 首句（藏进第二条 bullet 等于没写）②执行子代理要拿真实 id、只做三步（这条是**可判定的判据**，
 * 不是对事故的补救：那次执行子代理其实做对了，缺的是「做对了」此前没有可核对的形状）。 */
test('工具面不可用写在开篇首句（不是埋在 bullet 里），且不再重复一遍', () => {
  const text = awarenessText('ppt')
  const firstLine = String(text).split('\n')[0]
  assert.match(firstLine, /工具面上只有「ppt_\* \+ 地基」这一族/)
  assert.match(firstLine, /邮件、浏览器、画布、控屏等其它领域一律不在面上/)
  assert.equal(String(text).split('不在面上').length - 1, 1, '「不在面上」只应出现一次（挪到首句后不重复）')
})

test('执行子代理：prompt 必须带真实对象 id，且把活限定成三步（读核对 → 执行 → 核对结果）', () => {
  const locked = awarenessText('ppt')
  assert.match(locked, /执行子代理的 prompt 必须带上\*\*真实对象的 id\*\*/)
  assert.match(locked, /读该对象核对字段 → 执行这一件事 → 核对结果/)
  assert.match(locked, /不要让执行子代理自己翻找目标/)
  assert.match(locked, /审批对象是用户确认过的那一份/)

  const unlocked = unlockedText()
  assert.match(unlocked, /执行子代理的 prompt 要带真实对象 id/)
  assert.match(unlocked, /读该对象核对 → 执行这一件事 → 核对结果/)
})

test('出口政策把字节产物交给文件中心（file_put → @file/<id>），不是新传输通道', () => {
  const text = awarenessText('ppt')
  assert.match(text, /file_put 入库（默认 scope=work/)
  assert.match(text, /只回传 @file\/<id>/)
  assert.match(text, /file_path 换成本机绝对路径/)
})

test('出站交接：父会话先把产物放进公共文件夹，只把 @file/<id> 交给子代理', () => {
  const text = awarenessText('ppt')
  assert.match(text, /出站交接（父 → 子）/)
  assert.match(text, /先 file_put 入库（默认 scope=work/)
  assert.match(text, /这就是「公共文件夹」/)
  assert.match(text, /把 @file\/<id> 写进 prompt 作为交付对象/)
  assert.match(text, /ppt 导出 deck → file_put → 派子代理/)
  assert.match(text, /不要传本机临时路径/)
  assert.match(text, /第二个入口/)
})

test('子代理收到 @file/<id> 直接用，不要求父会话重发本机路径', () => {
  const text = childText('ppt')
  assert.match(text, /接手的产物以 @file\/<id> 形式出现/)
  assert.match(text, /file_path 换本机路径/)
  assert.match(text, /唯一真源/)
  assert.doesNotMatch(text, /新开一个会话/)
})

/* 2026-11-27 实盘两处卡点：子代理撞名直接 isError（首次 mail-sender 被占，只能第二次
 * 改 mail-sender-2 才发出去）；交接靠自然语言描述，同样的信息每次要重新拼。 */
test('命名先查重：写清撞名的报错原文与「换名重试」的处置', () => {
  const text = awarenessText('ppt')
  assert.match(text, /命名先查重/)
  assert.match(text, /list_agents/)
  assert.match(text, /is already used by another subagent/)
  assert.match(text, /撞名就换名重试/)
})

test('交接单：六段结构（领域/产出/来源/交付物形态/回传格式/禁止事项）缺一段就是猜', () => {
  const text = awarenessText('ppt')
  assert.match(text, /交接单（写进 prompt 的六段/)
  assert.match(text, /⓪先写第一行领域声明/)
  assert.match(text, /①要什么产出/)
  assert.match(text, /②来源/)
  assert.match(text, /③交付物形态/)
  assert.match(text, /④回传格式/)
  assert.match(text, /⑤禁止事项/)
})

/* 2026-11-27 实测：子代理的失败只会以「它自己写的 ok:false」回到父会话，
 * 框架不会另行包装成异常——父会话若不判定，就会把失败当结果用。 */
test('失败与兜底：父会话必须自己判定、限次重试、并把原始报错上报给用户', () => {
  const text = awarenessText('ppt')
  assert.match(text, /失败与兜底（子代理没做成怎么办）/)
  assert.match(text, /必须由你判定/)
  assert.match(text, /ok:false/)
  assert.match(text, /同一个失败连试两次为限/)
  assert.match(text, /原始报错原文、你已经试过什么、需要用户决定什么/)
  assert.match(text, /禁止把未完成说成完成/)
  assert.match(text, /禁止替子代理补写/)
})

test('子代理侧的失败回传格式与禁止编造', () => {
  const text = childText('ppt')
  assert.match(text, /失败怎么回传/)
  assert.match(text, /"ok":false/)
  assert.match(text, /"reason":"原始报错原文"/)
  assert.match(text, /"tried"/)
  assert.match(text, /"need"/)
  assert.match(text, /编造成功会让整条链路把错误当结果用/)
})

/* ---- 提示段：子代理会话 = 子代理契约 ---- */

test('子代理会话得到子代理契约，并点名父会话锁定的领域', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ parent: 'ppt' }).getSessionMode, getDomain: domainOf })
  const text = channel.promptText(promptContext(session('child', 'parent')))
  assert.match(text, /【子代理通道】/)
  assert.match(text, /父会话锁定在「ppt」工作模式/)
  assert.match(text, /不要调用「ppt」领域的工具/)
  assert.match(text, /只回传素材\/结论\/文件绝对路径/)
  assert.match(text, /回传文件：图片、截图、表格等字节产物用 file_put 入库/)
  assert.doesNotMatch(text, /【委派通道（子代理）】/, '子代理不该拿到父会话的出口政策')
})

test('父会话未锁的子代理仍拿子代理契约，未锁定的顶层会话拿委派纪律', () => {
  const channel = createChannel({ getSessionMode: fakeStore({}).getSessionMode, getDomain: domainOf })
  /* 2026-11-27 取证修正：旧行为是「父未锁 → 空串」，结果 888 个会话里只有 2 个见过委派契约
   * （89 次派发只有 1 次写【领域】、1 次提 @file）。子代理侧的红线（不自锁/不代写/走 @file/
   * 失败回传）与父会话是否锁定无关，必须下发。 */
  const child = channel.promptText(promptContext(session('child', 'parent')))
  assert.match(child, /【子代理通道】/)
  assert.doesNotMatch(child, /父会话锁定在「/, '父未锁时不应宣称父会话锁了某领域')
  const plain = channel.promptText(promptContext(session('plain')))
  assert.match(plain, /【委派纪律】/)
  assert.match(plain, /大扇出用 workflow/)
})

test('子代理自己已被锁 → 仍给子代理契约（锁定文案归 mode-gate，本插件只补子代理红线）', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ child: 'browser', parent: 'ppt' }).getSessionMode, getDomain: domainOf })
  const text = channel.promptText(promptContext(session('child', 'parent')))
  /* 2026-11-27 日志取证（子会话 62fe7a5b seq=31）：旧行为是「自己已锁 → 发父侧出口政策」，
   * 于是子代理被教「再派一个 subagent」——内核按 depth 2 硬拒，且红线被顶掉。 */
  assert.match(text, /【子代理通道】/, '子代理恒拿子代理契约')
  assert.match(text, /父会话锁定在「ppt」工作模式/)
  assert.doesNotMatch(text, /用 subagent 派一个子代理/, '不得教子代理再派生（depth 2 会被硬拒）')
})

/* ---- 硬闸 ---- */

test('硬闸：子代理调用父会话锁定领域的工具 → 拒绝，并说明「写了父会话也看不到」', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ parent: 'ppt' }).getSessionMode, getDomain: domainOf })
  const denial = channel.guard(exec('ppt_write', session('child', 'parent')))
  assert.ok(denial, '必须拒绝')
  assert.equal(denial.info.code, CHANNEL_BLOCKED)
  assert.equal(denial.info.name, 'DelegationChannelBlocked')
  assert.equal(denial.info.parentLock, 'ppt')
  assert.equal(denial.info.domain, 'ppt')
  assert.match(denial.reason, /本会话是子代理，父会话锁定在「ppt」工作模式/)
  assert.match(denial.reason, /子代理不得代写/)
  assert.match(denial.reason, /回传父会话/)
})

test('硬闸只拦父锁领域：子代理做网采/邮件草拟一律放行', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ parent: 'ppt' }).getSessionMode, getDomain: domainOf })
  assert.equal(channel.guard(exec('browser_click', session('child', 'parent'))), undefined)
  assert.equal(channel.guard(exec('mail_compose', session('child', 'parent'))), undefined)
})

test('硬闸不碰普通会话、也不碰无领域工具', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ parent: 'ppt' }).getSessionMode, getDomain: domainOf })
  assert.equal(channel.guard(exec('ppt_write', session('plain'))), undefined, '非子代理不受委派闸约束')
  assert.equal(channel.guard(exec('write', session('child', 'parent'))), undefined, '无领域工具恒可见')
  assert.equal(channel.guard(exec('unknown_tool', session('child', 'parent'))), undefined)
})

test('子代理自己已被锁 → 放行，判定留给 mode-gate（避免两个闸给两套说法）', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ child: 'browser', parent: 'ppt' }).getSessionMode, getDomain: domainOf })
  assert.equal(channel.guard(exec('ppt_write', session('child', 'parent'))), undefined)
})

/* ---- 依赖缺席 / 缓存 ---- */

test('依赖全缺时不炸：提示仍可下发（子代理契约 / 委派纪律），硬闸全部放行', () => {
  const channel = createChannel()
  assert.match(channel.promptText(promptContext(session('child', 'parent'))), /【子代理通道】/)
  assert.match(channel.promptText(promptContext(session('s1'))), /【委派纪律】/)
  assert.equal(channel.guard(exec('ppt_write', session('child', 'parent'))), undefined)
  assert.equal(parentSessionIdOf(null), '')
  assert.equal(parentSessionIdOf({}), '')
})

test('work-store 抛错也降级为「未锁」，不影响工具调用', () => {
  const channel = createChannel({ getSessionMode: () => { throw new Error('boom') }, getDomain: domainOf })
  assert.match(channel.promptText(promptContext(session('child', 'parent'))), /【子代理通道】/)
  assert.equal(channel.guard(exec('ppt_write', session('child', 'parent'))), undefined)
})

test('已落定的锁被缓存（每步组装提示不再反复读库）；未锁不缓存', () => {
  const store = fakeStore({ s1: 'ppt' })
  const channel = createChannel({ getSessionMode: store.getSessionMode, getDomain: domainOf })
  channel.promptText(promptContext(session('s1')))
  channel.promptText(promptContext(session('s1')))
  assert.equal(store.reads.length, 1, '同一个 sid 的锁只读一次')
  channel.promptText(promptContext(session('s2')))
  channel.promptText(promptContext(session('s2')))
  assert.equal(store.reads.filter((id) => id === 's2').length, 2, '未锁不缓存（可能稍后被认领）')
})

test('提示段常量：独立于 mode-gate 的段名，order 排在它之后', () => {
  assert.equal(PROMPT_SECTION, 'capyclaw:delegation-channel')
  assert.notEqual(PROMPT_SECTION, 'capyclaw:session-mode-lock', '不得与 mode-gate 抢同一个 section')
  assert.ok(PROMPT_ORDER > 900, '排在 mode-gate 感知段（900）之后')
  assert.match(childText('mail'), /【子代理通道】/)
})

/* ---- 会话形状容错：只认 agent.session 会让两道闸一起静默失效 ---- */

test('sessionOf：四种会话形状都认（模型切换后 agent.session 会缺席）', () => {
  const s = { id: 'sid-1', header: {} }
  assert.deepEqual(sessionOf({ agent: { session: s } }), s, '标准形状')
  assert.deepEqual(sessionOf({ session: s }), s, 'context.session')
  assert.equal(sessionOf({ sessionId: 'sid-1' }).id, 'sid-1', '裸字符串 sessionId')
  assert.equal(sessionOf({ agent: { sessionId: 'sid-1' } }).id, 'sid-1', 'agent.sessionId')
  assert.equal(sessionOf({}), null)
  assert.equal(sessionOf(null), null)
})

test('非 agent.session 形状下硬闸仍然拒绝（否则子代理静默获得代写权限）', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ parent: 'ppt' }).getSessionMode, getDomain: domainOf })
  const child = session('child', 'parent')
  for (const shaped of [{ session: child }, { sessionId: child }, { agent: { sessionId: child.id, session: child } }]) {
    const verdict = channel.guard({ name: 'ppt_write', ...shaped })
    assert.ok(verdict, `形状 ${JSON.stringify(Object.keys(shaped))} 下 guard 必须仍然拒绝`)
    assert.equal(verdict.info.code, CHANNEL_BLOCKED)
  }
})

test('非 agent.session 形状下子代理契约仍然下发（否则子代理看不到红线）', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ parent: 'ppt' }).getSessionMode, getDomain: domainOf })
  const child = session('child', 'parent')
  assert.match(channel.promptText({ session: child }), /【子代理通道】/)
  assert.match(channel.promptText({ sessionId: child }), /【子代理通道】/)
})

/* 2026-11-27 日志取证（子会话 62fe7a5b）：子代理用了 browser 工具被 browser 套件认领后，
 * 自己的 lockOf 变成 'browser'，于是下发了父侧出口政策（教它「派 subagent」——它再派会被
 * 内核按 depth 2 硬拒），同时把红线顶掉。故子代理恒拿子代理契约。 */
test('子代理即使被领域认领，也拿子代理契约而不是父侧出口政策', () => {
  const store = fakeStore({ parent: 'ppt', child: 'browser' })
  const channel = createChannel({ getSessionMode: store.getSessionMode, getDomain: domainOf })
  const text = channel.promptText(promptContext(session('child', 'parent')))
  assert.match(text, /【子代理通道】/, '子代理恒拿子代理契约')
  assert.doesNotMatch(text, /【委派通道（子代理）】/, '不得下发教它再派 subagent 的出口政策')
  assert.doesNotMatch(text, /本会话锁定在「browser」/)
  assert.match(text, /父会话锁定在「ppt」工作模式/)
})

/* ---- 子会话能力分配契约（唯一机制） ---- */

/* 2026-11-27 用户定调：「避免多重实现，给 ai 太多选择导致 ai 不能集中注意力」。
 * 故分配点收敛成一个：父会话在派发 prompt 第一行写「【领域】<name>」，单值、无候选。 */

test('能力分配契约：父侧只讲一种派发写法，领域的合法名单来自 mode-gate 而不是本地清单', () => {
  const channel = createChannel({
    getSessionMode: fakeStore({ s1: 'ppt' }).getSessionMode,
    getDomain: domainOf,
    getKinds: () => ['browser', 'canvas', 'mail', 'ppt', 'rsp'],
  })
  const text = channel.promptText(promptContext(session('s1')))
  assert.match(text, /能力分配（唯一入口）/)
  assert.match(text, /第一行/)
  assert.match(text, /只写一个领域，不写候选/)
  assert.match(text, /不点名具体工具/)
  assert.match(text, /本进程可见的领域：browser \/ canvas \/ mail \/ ppt \/ rsp/, '名单必须来自 knownKinds')
  assert.match(text, /套件在隔离环境里可能另有领域名/, '名单不完整要说清楚，不能假装是全集')
  assert.match(text, /这一行是强制的/, '必须写明缺声明会被硬拒，而不是「建议」')
  assert.match(text, /【领域】none/, '只读派发要有显式的 none 写法')
})

test('能力分配契约：拿不到 knownKinds 时指向 mode_status，不自造名单', () => {
  const text = awarenessText('ppt')
  assert.match(text, /以 mode_status \/ mode_lock 报的合法列表为准/)
  assert.doesNotMatch(text, /browser \/ canvas \/ mail \/ ppt \/ rsp/)
})

test('能力分配契约：子代理侧写明领域来自第一行、无声明则 fail-closed、不得 mode_lock', () => {
  const text = childText('ppt')
  assert.match(text, new RegExp(`你的领域由父会话分配：派发 prompt 第一行的「${DOMAIN_PREFIX}<name>」`))
  assert.match(text, /没有那一行 = 没分配/)
  assert.match(text, /碰到领域工具就停下按失败格式回报/)
  assert.match(text, /不要自己挑一个领域顶上/)
  assert.match(text, /不要调用 mode_lock/)
})

test('domainLine / declaredDomainOf：只认第一行的单值声明，候选与缺失都算没分配', () => {
  assert.equal(domainLine('Mail'), '【领域】Mail')
  assert.equal(domainLine('  '), '')
  assert.equal(declaredDomainOf('【领域】mail\n【产出】发信'), 'mail')
  assert.equal(declaredDomainOf('\n\n【领域】browser\n其余'), 'browser', '跳过空行')
  assert.equal(declaredDomainOf('【领域】mail 或 browser'), '', '候选不算分配')
  assert.equal(declaredDomainOf('【产出】x\n【领域】mail'), '', '不在第一行就不算')
  assert.equal(declaredDomainOf('直接把这份 deck 发出去'), '', '没有声明')
  assert.equal(declaredDomainOf(null), '')
})

test('硬闸：子代理调用 mode_lock → 拒绝，并指向「派发时分配」', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ parent: 'ppt' }).getSessionMode, getDomain: domainOf })
  const verdict = channel.guard(exec('mode_lock', session('child', 'parent')))
  assert.ok(verdict, '子代理不得自锁')
  assert.equal(verdict.info.code, CHANNEL_BLOCKED)
  assert.equal(verdict.info.rule, 'self-allocate')
  assert.match(verdict.reason, /能力只在派发时分配/)
  assert.match(verdict.reason, /需要父会话另派/)
})

test('硬闸：非子代理（没有父会话）调 mode_lock 照旧放行', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ s1: 'ppt' }).getSessionMode, getDomain: domainOf })
  assert.equal(channel.guard(exec('mode_lock', session('s1'))), undefined)
  assert.equal(channel.guard(exec('mode_lock', session('solo'))), undefined)
})

/* ---- 硬闸 1/2：派发那一刻校验能力分配（execution.arguments.prompt 可读）---- */

const dispatch = (toolName, s, prompt) => ({ name: toolName, arguments: { prompt, description: 'd' }, agent: { session: s } })

test('派发闸：已锁定会话缺第一行领域声明 → 拒，并给出可照抄的写法', () => {
  const channel = createChannel({
    getSessionMode: fakeStore({ s1: 'ppt' }).getSessionMode,
    getDomain: domainOf,
    getKinds: () => ['browser', 'canvas', 'mail', 'ppt', 'rsp'],
  })
  const verdict = channel.guard(dispatch('subagent', session('s1'), '帮我把这份 deck 发出去'))
  assert.ok(verdict, '缺声明必须拒')
  assert.equal(verdict.info.code, CHANNEL_BLOCKED)
  assert.equal(verdict.info.rule, 'undeclared-domain')
  assert.equal(verdict.info.tool, 'subagent')
  assert.equal(verdict.info.parentKind, 'ppt')
  assert.match(verdict.reason, /第一行/)
  assert.match(verdict.reason, /【领域】<name>/)
  assert.match(verdict.reason, /【领域】none/)
})

test('派发闸：只校验「有没有写」，不校验值对不对（knownKinds 看不到隔离环境里的领域名）', () => {
  const channel = createChannel({
    getSessionMode: fakeStore({ s1: 'ppt' }).getSessionMode,
    getDomain: domainOf,
    getKinds: () => ['browser', 'canvas', 'mail', 'ppt', 'rsp'],
  })
  /* mail 就在名单里也好、linux 不在名单里也好，只要写了就放行——准入会误杀真实目标 */
  assert.equal(channel.guard(dispatch('subagent', session('s1'), '【领域】linux\n【产出】x')), undefined)
  assert.equal(channel.guard(dispatch('subagent', session('s1'), '【领域】whatever\n【产出】x')), undefined)
})

test('派发闸：合法领域 / none / 未锁定会话 / 子代理自己派发 → 一律放行', () => {
  const channel = createChannel({
    getSessionMode: fakeStore({ s1: 'ppt', other: 'mail', parent: 'ppt' }).getSessionMode,
    getDomain: domainOf,
    getKinds: () => ['browser', 'canvas', 'mail', 'ppt', 'rsp'],
  })
  assert.equal(channel.guard(dispatch('subagent', session('s1'), '【领域】mail\n【产出】x')), undefined)
  assert.equal(channel.guard(dispatch('subagent', session('s1'), '【领域】none\n【产出】查一遍仓库')), undefined)
  assert.equal(channel.guard(dispatch('subagent_fork', session('s1'), '【领域】browser\n【产出】x')), undefined)
  /* 未锁定的会话没有领域词汇表，不逼它写声明 */
  assert.equal(channel.guard(dispatch('subagent', session('solo'), '随手指派')), undefined)
  /* 子代理自己再派：内核的 depth 上限会拦，闸不抢答 */
  assert.equal(channel.guard(dispatch('subagent', session('child', 'parent'), '随手指派')), undefined)
})

test('派发闸：拿不到 knownKinds 时只校验「有没有声明」，不误杀合法声明', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ s1: 'ppt' }).getSessionMode, getDomain: domainOf })
  assert.ok(channel.guard(dispatch('subagent', session('s1'), '没有声明')))
  assert.equal(channel.guard(dispatch('subagent', session('s1'), '【领域】whatever\n【产出】x')), undefined)
})

test('派发闸：非派发工具（含领域工具）不受影响', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ s1: 'ppt' }).getSessionMode, getDomain: domainOf })
  assert.equal(channel.guard(exec('write', session('s1'))), undefined)
  assert.equal(channel.guard(exec('ppt_write', session('s1'))), undefined)
})

/* ---- 字节交接闸（@file 强制）：与锁无关，未锁定会话同样生效 ---- */

const execArgs = (name, s, args) => ({ name, arguments: args, agent: { session: s } })

test('派发 prompt 里传本机临时路径 → 硬拒，要求改走 @file', () => {
  const channel = createChannel({ getSessionMode: fakeStore({}).getSessionMode, getDomain: domainOf })
  const blocked = channel.guard(execArgs('subagent', session('plain'), {
    prompt: '把这些图发出去：C:\\Users\\tester\\AppData\\Local\\Temp\\deck-final.pptx',
  }))
  assert.ok(blocked, '未锁定会话也要拦：临时路径不是分发入口')
  assert.equal(blocked.info.code, CHANNEL_BLOCKED)
  assert.equal(blocked.info.rule, 'temp-path-handoff')
  assert.match(blocked.reason, /file_put/)
  assert.match(blocked.reason, /@file\(<id>\)|\@file\/<id>/)
})

test('同一份产物改成 @file/<id> 交接 → 放行', () => {
  const channel = createChannel({ getSessionMode: fakeStore({}).getSessionMode, getDomain: domainOf })
  assert.equal(channel.guard(execArgs('subagent', session('plain'), {
    prompt: '把这批产物发出去：@file/3f2a9c（原 C:\\Users\\tester\\AppData\\Local\\Temp\\deck-final.pptx 已入库）',
  })), undefined, '提到 @file 时允许同时保留来源路径做追溯')
})

test('仓库内绝对路径是正常只读定位信息 → 不拦', () => {
  const channel = createChannel({ getSessionMode: fakeStore({}).getSessionMode, getDomain: domainOf })
  assert.equal(channel.guard(execArgs('subagent', session('plain'), {
    prompt: '在 C:\\work\\capyclaw 里只读调研，不要改文件',
  })), undefined)
})

test('仓库内 .tmp-* 临时脚本 → 不拦（子代理继承同一工作目录，读得到）', () => {
  const channel = createChannel({ getSessionMode: fakeStore({}).getSessionMode, getDomain: domainOf })
  assert.equal(channel.guard(execArgs('subagent', session('plain'), {
    prompt: '跑一下仓库根的 .tmp-probe2.mjs，参数给它 session id',
  })), undefined, '仓库内临时脚本不是「父会话私有的临时目录」，拦了属误拦')
})

test('macOS 的 TMPDIR（/var/folders/…）也算系统临时目录 → 拒', () => {
  const channel = createChannel({ getSessionMode: fakeStore({}).getSessionMode, getDomain: domainOf })
  const blocked = channel.guard(execArgs('subagent', session('plain'), {
    prompt: '把 /var/folders/xy/abc123/T/deck.pdf 发出去',
  }))
  assert.ok(blocked)
  assert.equal(blocked.info.rule, 'temp-path-handoff')
})

test('未锁定会话派发不要求【领域】声明（没有领域词汇表，逼它写只会造出无意义第一行）', () => {
  const channel = createChannel({ getSessionMode: fakeStore({}).getSessionMode, getDomain: domainOf })
  assert.equal(channel.guard(execArgs('subagent', session('plain'), { prompt: '帮我查一下 X 的最新价格' })), undefined)
})

test('已锁定会话派发缺【领域】第一行 → 仍然硬拒（P0 能力分配闸没被放松）', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ s1: 'ppt' }).getSessionMode, getDomain: domainOf })
  const blocked = channel.guard(execArgs('subagent', session('s1'), { prompt: '帮我查一下 X 的最新价格' }))
  assert.ok(blocked)
  assert.equal(blocked.info.rule, 'undeclared-domain')
})

/* 2026-12-01 事故：模型把交接单正文写进自己发明的 `task` 参数，闸只读 `prompt` →
 * 读到空串 → 报「必须写【领域】」。模型于是反复改写正文（它明明写了），永远修不好，
 * 实测 11 连败。读别名之外，正文真的缺席时也必须报「参数缺失」，别拿领域声明顶包。 */
test('正文写在 task 参数里（模型自造参数名）→ 能读到，按正文判定而不是误报「没写领域」', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ s1: 'ppt' }).getSessionMode, getDomain: domainOf })
  // 写了【领域】→ 放行
  assert.equal(channel.guard(execArgs('subagent', session('s1'), {
    task: '【领域】mail\n把已经导出的 deck.pdf 发到 test@example.com，主题「PPT demo」。回传：只回「已发/失败原因」。',
  })), undefined)
  // 没写【领域】→ 仍然按 undeclared-domain 拒（闸没放松，只是读到了正文）
  const blocked = channel.guard(execArgs('subagent', session('s1'), { task: '帮我查一下 X 的价格' }))
  assert.ok(blocked)
  assert.equal(blocked.info.rule, 'undeclared-domain')
})

test('真的没传正文 → 报「参数缺失」，且点明参数名（不再指向领域声明）', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ s1: 'ppt' }).getSessionMode, getDomain: domainOf })
  const blocked = channel.guard(execArgs('subagent', session('s1'), { name: 'mail-sender' }))
  assert.ok(blocked)
  assert.equal(blocked.info.rule, 'missing-prompt')
  assert.match(blocked.reason, /description.*prompt/s)
  assert.doesNotMatch(blocked.reason, /第一行.*【领域】<name>」之后/s)
})

/* `description` 是 3-5 个词的短标签，不是正文。只有它的时候必须报「缺 prompt」——
 * 拿它当正文会把「参数缺失」误报成「没写领域」，又回到事故里那个错误方向。 */
test('只传了 description（短标签）→ 仍报「参数缺失」，不把它当正文', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ s1: 'ppt' }).getSessionMode, getDomain: domainOf })
  const blocked = channel.guard(execArgs('subagent', session('s1'), {
    description: '发邮件给 test',
    name: 'mail-sender',
  }))
  assert.ok(blocked)
  assert.equal(blocked.info.rule, 'missing-prompt', '短标签不能当正文，否则会误判成没写领域')
  assert.deepEqual(blocked.info.keys, ['description', 'name'])
})

/* prompt 传空串 + task 有正文：必须取到 task（`??` 会在空串上短路，这是真会踩的坑）。 */
test('prompt 是空串、task 有正文 → 按 task 判定', () => {
  const channel = createChannel({ getSessionMode: fakeStore({ s1: 'ppt' }).getSessionMode, getDomain: domainOf })
  assert.equal(channel.guard(execArgs('subagent', session('s1'), {
    prompt: '',
    task: '【领域】mail\n把我刚导出的 deck 发给 test@example.com。回传：只回「已发/失败原因」。',
  })), undefined)
})

test('子代理再派发也要过字节交接闸（深度问题归内核，交接问题归本插件）', () => {
  const channel = createChannel({ getSessionMode: fakeStore({}).getSessionMode, getDomain: domainOf })
  const blocked = channel.guard(execArgs('subagent', session('child', 'parent'), {
    prompt: '继续处理 /tmp/half-done.json',
  }))
  assert.ok(blocked)
  assert.equal(blocked.info.rule, 'temp-path-handoff')
})