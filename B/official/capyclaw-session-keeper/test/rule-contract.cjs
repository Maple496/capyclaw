/*
 * 规则契约测试（用户规则的不变量钉死层）——与 regression.cjs 的行为测试互补。
 *
 * ⚠️ 变更管制（见工作区根 AGENTS.md）：
 * 本文件钉死的是【用户亲自制定的顶栏标签规则】，不是普通实现细节。
 * 如果你的改动使本文件失败：禁止修改本测试来迁就改动。
 * 停下，向用户说明冲突，请求明确授权；只有用户明确要求改规则时才可同步更新。
 *
 * 事故背景：2026-11-23 夜另一会话新增第四来源 host（session-watch 自动纳入每个
 * 运行中会话），并把当时的行为测试一并改写以迁就新行为——规则因此失守。
 * 本契约测试直接扫描源码结构，独立于行为测试，作为第二道绊线。
 *
 * 运行：node test/rule-contract.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')

let passed = 0
function assert(cond, msg) {
  if (!cond) {
    console.error('RULE CONTRACT VIOLATION: ' + msg)
    console.error('这是用户规则契约。禁止改本测试迁就实现——请停下并向用户请求授权（见根 AGENTS.md）。')
    process.exit(1)
  }
  passed++; console.log('ok - ' + msg)
}

const keeperDir = path.join(__dirname, '..')
const keeperSrc = fs.readFileSync(path.join(keeperDir, 'client', 'client.js'), 'utf8')
const tabsSrc = fs.readFileSync(path.join(keeperDir, '..', 'capyclaw-session-tabs', 'client', 'client.js'), 'utf8')
const workbenchDir = path.join(keeperDir, '..', '..', '..', 'A', 'projects', 'capyclaw', 'workbench')
const hostSrc = fs.readFileSync(path.join(workbenchDir, 'lib', 'host.mjs'), 'utf8')
const portSrc = fs.readFileSync(path.join(workbenchDir, 'lib', 'session-port.mjs'), 'utf8')

/* ==== 契约 1：来源白名单恰好三个，不得增删 ==== */
{
  const m = keeperSrc.match(/var ALLOWED_SOURCES = \{([^}]*)\}/)
  assert(m, 'keeper 必须存在 ALLOWED_SOURCES 白名单闸')
  const keys = (m[1].match(/'([a-z-]+)'/g) || []).map(s => s.replace(/'/g, ''))
  assert(JSON.stringify(keys) === JSON.stringify(['user-open', 'user-create', 'agent']),
    '来源白名单恰好 = user-open/user-create/agent（用户规则：其余一切自动添加禁止）')
}

/* ==== 契约 2：keeper 不得有任何「第二宿主通道」或自动纳入轮询 ==== */
{
  assert(!/HOST_PENDING_PATH/.test(keeperSrc), 'keeper 不得有 host-pending 端点常量（规则④已废除）')
  assert(!/function pollHostTabs/.test(keeperSrc), 'keeper 不得有 pollHostTabs（规则④已废除）')
  assert(!/manage\(\s*id\s*,\s*'host'\s*\)/.test(keeperSrc), 'keeper 不得以 host 来源纳入')
  const tick = keeperSrc.match(/function tick\(\)\s*\{([^}]*)\}/)
  assert(tick, 'keeper 必须存在 tick')
  assert(/beat\(\)/.test(tick[1]) && /pollAgentTabs\(\)/.test(tick[1]), 'tick = beat + pollAgentTabs')
  assert(!/pollHostTabs/.test(tick[1]), 'tick 不得含 host 轮询')
  /* 心跳判活段不得无条件 enroll：enroll 调用只允许出现在 manage 与手势门控分支。
     结构钉死：beat 内若出现 enroll，必须同段存在 gestureActive 门控。 */
  const beat = keeperSrc.match(/function beat\(\)\s*\{([\s\S]*?)\n      \}/)
  assert(beat, 'keeper 必须存在 beat')
  if (/enroll\(/.test(beat[1])) {
    assert(/gestureActive\(\)/.test(beat[1]), 'beat 内的 enroll 必须受用户手势门控（无手势不纳入）')
  }
}

/* ==== 契约 3：tabs 薄 UI 只以人为来源调 manage ==== */
{
  const calls = tabsSrc.match(/keeper\.manage\([^)]*\)/g) || []
  assert(calls.length >= 2, 'tabs 必须经 keeper.manage 纳入（open/create 两处）')
  for (const c of calls) {
    assert(/'user-open'|'user-create'/.test(c), 'tabs manage 只允许 user-open/user-create：' + c)
  }
  assert(!/keeper\.manage\([^)]*'agent'/.test(tabsSrc), 'tabs 不得冒充 agent 来源')
}

/* ==== 契约 4：宿主侧只有 agent-pending 一条加标签通道 ==== */
{
  assert(!/host-pending/.test(hostSrc), 'host.mjs 不得注册 host-pending 端点（规则④已废除）')
  /* 只查实际代码行（import/调用），注释里的「已移除」历史说明不算装配。 */
  const hostCodeLines = hostSrc.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
  assert(!hostCodeLines.some(l => /session-watch|createSessionWatch/.test(l)), 'host.mjs 代码不得装配 session-watch（规则④已废除）')
  assert(!fs.existsSync(path.join(workbenchDir, 'lib', 'session-watch.mjs')), 'session-watch.mjs 必须不存在（规则④已废除）')
  assert(/agent-pending/.test(hostSrc), 'host.mjs 必须保留 agent-pending 端点（AI 派发唯一通道）')
  assert(!/noteHostTabs|drainHostTabs/.test(portSrc), 'session-port 不得有 host 队列（规则④已废除）')
  assert(/drainAgentTabs/.test(portSrc), 'session-port 必须保留 AI 标签队列')
}

/* ==== 契约 5：关闭/留存与独立性闸仍在 ==== */
{
  assert(/function unmanage/.test(keeperSrc), 'keeper 必须有 unmanage（人为关闭唯一路径）')
  assert(/archiveSession/.test(keeperSrc), '独立性闸②（关空白即归档）必须在')
  assert(/installStartGate/.test(keeperSrc), '独立性闸①（新建必真新建）必须在')
  assert(/p\.v !== SCHEMA && p\.v !== 3/.test(keeperSrc), 'v3 迁移保留必须在（重启不丢标签）')
}

console.log('\n' + passed + ' rule-contract assertions passed (用户规则不变量)')
