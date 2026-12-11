/*
 * 规则契约测试（用户规则的不变量钉死层）——与 regression.cjs 的行为测试互补。
 *
 * ⚠️ 变更管制（见工作区根 AGENTS.md）：
 * 本文件钉死的是【用户亲自制定的顶栏标签规则】，不是普通实现细节。
 * 如果你的改动使本文件失败：禁止修改本测试来迁就改动。
 * 停下，向用户说明冲突，请求明确授权；只有用户明确要求改规则时才可同步更新。
 *
 * 2026-11-25 规则收敛（用户：「用最简的规则，而不是每次都加新的补丁」）：
 *   规则一：标签集合只有一份，只有宿主进程能写；窗口全是只读投影。
 *   规则二：只有 admit/close/move 三个动作能改它，admit 来源白名单受控。
 * 本文件因此改为钉死【结构约束】——客户端不许持有集合/持久化/纳入口径，
 * 真源必须在宿主且只暴露那三个动作。历史三次事故（心跳自动纳入 / 第四来源 host /
 * 多窗口互相覆盖复活）在这个结构下都写不出来，不需要逐个打补丁再逐个抓。
 *
 * 2026-11-25 用户授权变更（当前对话明确提出，非 AI 擅自；见根 AGENTS.md 变更管制）：
 *   ① 侧栏点出来的话题默认固定（user-open）——tabs 用 document 委托监听会话树行
 *      `data-row-key="session:<id>"` 的显式点击/Enter/Space，不是 activeId 推断；
 *   ② 📌「固定当前会话」按钮删除（pin/bridge.pin/cst-pin 不得再存在）；
 *   ③ 正在运行的会话必进顶栏（规则三）——宿主-only `running` 来源，由 running-tabs
 *      reconciler 按真实 running 判定直写真源；HTTP admit 拒客户端提交 running。
 *   白名单因此 = user-open/user-create/agent（客户端可用）+ running（宿主内部专用）。
 *
 * 2026-12-03 用户授权更新（当前对话确认）：`session-port.mjs` 已在 b7c389d 作为
 * 「无消费者的会话创建端口」删除（capyclaw_open_session / conductor_spawn_subsession
 * 工具面 2026-11-25 退休），本文件原本钉的 `admit(sessionId,'agent')` 实现已不存在。
 * 用户授权把契约更新到现状：白名单不变（agent 仍保留，供宿主侧派发直达真源），
 * 但不再钉一个已删除的中间层；宿主 HTTP admit 仍只走 tabStore.admit(id, source)。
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
/* 宿主真源在 l4-shell（2026-12-11 用户授权：套件迁到 ../capyclaw-app-suites 后只改路径，断言不变）。 */
const workbenchDir = path.join(keeperDir, '..', 'capyclaw-workbench')
const hostSrc = fs.readFileSync(path.join(workbenchDir, 'lib', 'host.mjs'), 'utf8')
const storeSrc = fs.readFileSync(path.join(workbenchDir, 'lib', 'tab-store.mjs'), 'utf8')
const runningSrc = fs.readFileSync(path.join(workbenchDir, 'lib', 'running-tabs.mjs'), 'utf8')
/* 只看代码行，注释里的历史说明不算实现。 */
const code = src => src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
const keeperCode = code(keeperSrc)
const tabsCode = code(tabsSrc)
const hostCode = code(hostSrc)
const storeCode = code(storeSrc)
const runningCode = code(runningSrc)

/* ==== 规则一·A：真源在宿主，且只有三个写入动作 ==== */
{
  assert(/export function createTabStore/.test(storeSrc), '宿主必须有唯一真源 tab-store')
  const m = storeSrc.match(/export const TAB_SOURCES = \[([^\]]*)\]/)
  assert(m, 'tab-store 必须声明来源白名单 TAB_SOURCES')
  const keys = (m[1].match(/'([a-z-]+)'/g) || []).map(s => s.replace(/'/g, ''))
  assert(JSON.stringify(keys) === JSON.stringify(['user-open', 'user-create', 'agent', 'running']),
    '来源白名单恰好 = user-open/user-create/agent/running（前三客户端可用，running 宿主-only；不得增删）')
  /* 对外方法面恰好四个：list（只读）+ 三个写入动作。 */
  const methods = (storeCode.match(/^\s{4}(list|admit|close|move|[A-Za-z_$][\w$]*)\(/gm) || [])
    .map(s => s.trim().replace(/\($/, ''))
  assert(JSON.stringify(methods.slice().sort()) === JSON.stringify(['admit', 'close', 'list', 'move']),
    '真源对外只有 list/admit/close/move（无批量替换、无 setIds 之类的第二入口）')
  assert(/TAB_SOURCES\.indexOf\(src\) < 0/.test(storeCode), 'admit 必须校验来源白名单')
  /* 写入动作只经真源；宿主端点只暴露这三个 + 只读 state。 */
  assert(/const ACTIONS = new Set\(\['admit', 'close', 'move'\]\)/.test(hostCode)
    && /ACTIONS\.has\(action\)/.test(hostCode),
    'host 端点只暴露 admit/close/move 三个写入动作')
  assert(/suffix === '\/state'/.test(hostCode) && /tabStore\.list\(\)/.test(hostCode),
    'host 必须提供只读投影端点 state')
  assert(/createTabStore\(/.test(hostCode), 'host 必须装配唯一真源')
}

/* ==== 规则一·B：客户端不得持有第二份集合（历史三次复发的共同根因） ==== */
{
  assert(!/localStorage/.test(keeperCode), 'keeper 不得读写 localStorage（集合真源在宿主）')
  assert(!/sessionStorage/.test(keeperCode), 'keeper 不得用 sessionStorage 存标签')
  assert(!/addEventListener\('storage'/.test(keeperCode), 'keeper 不需要 storage 跟随（无本地集合就没有跨窗覆盖）')
  assert(!/baseline|merged|saveIds|loadPersisted|parseIds/.test(keeperCode),
    'keeper 不得有持久化/三方合并补丁（真源收敛后整段删除）')
  assert(!/localStorage|sessionStorage/.test(tabsCode), 'tabs 薄 UI 不得持久化标签')
  /* 客户端 ids 只能来自宿主投影：唯一的赋值点必须是 adopt(ids)。 */
  const assigns = keeperCode.match(/state\.ids\s*=[^=]/g) || []
  assert(assigns.length === 1, 'state.ids 只允许一处赋值（采纳宿主投影）')
  assert(/function adopt\(ids\)\s*\{\s*state\.ids = ids/.test(keeperCode), '该唯一赋值必须在 adopt(ids) 内')
  assert(/function pullState\(\)/.test(keeperCode) && /STATE_PATH/.test(keeperCode), '必须有拉取宿主投影的 pullState')
  assert(!/state\.ids\.push|state\.ids\.splice|state\.ids\.concat/.test(keeperCode),
    'keeper 不得本地增删标签集合（只能采纳宿主结果）')
}

/* ==== 规则二：客户端没有任何纳入口径，只转交用户显式意图 ==== */
{
  assert(!/userActivation|gestureActive/.test(keeperCode), 'keeper 不得做用户手势推断（推断补丁已删）')
  assert(!/function enroll/.test(keeperCode), 'keeper 不得有本地纳入函数 enroll')
  assert(!/prevActiveId/.test(keeperCode), 'keeper 不得靠主视图变更推断纳入')
  const tick = keeperCode.match(/function tick\(\)\s*\{([^}]*)\}/)
  assert(tick, 'keeper 必须存在 tick')
  assert(/beat\(\)/.test(tick[1]) && /pullState\(\)/.test(tick[1]), 'tick = 判活 + 拉投影')
  assert(!/admit|manage\(/.test(tick[1]), 'tick 绝不触发纳入')
  const beat = keeperCode.match(/function beat\(\)\s*\{([\s\S]*?)\n      \}/)
  assert(beat, 'keeper 必须存在 beat')
  assert(!/admit|manage\(|enroll\(/.test(beat[1]), 'beat 只判活，绝不纳入任何会话')
  /* 三个动作全部转交宿主。 */
  assert(/post\('admit'/.test(keeperCode), 'manage ⇒ 转交宿主 admit')
  assert(/post\('close'/.test(keeperCode), 'unmanage ⇒ 转交宿主 close')
  assert(/post\('move'/.test(keeperCode), 'move ⇒ 转交宿主 move')
  /* 不得再有轮询式纳入通道（host/agent pending 都是客户端持集合时代的产物）。 */
  assert(!/host-pending|pollHostTabs|HOST_PENDING/.test(keeperCode + hostCode), '不得有规则④ host 自动纳入通道')
  assert(!/agent-pending|pollAgentTabs|drainAgentTabs/.test(keeperCode + hostCode),
    '不得有 agent-pending 轮询中转（AI 派发由宿主直接写真源）')
  assert(!fs.existsSync(path.join(workbenchDir, 'lib', 'session-watch.mjs')), 'session-watch.mjs 必须不存在')
  assert(!hostCode.split('\n').some(l => /session-watch|createSessionWatch/.test(l)), 'host 不得装配 session-watch')
  /* AI 派发（2026-12-03 用户授权更新）：session-port 已于 b7c389d 因「无消费者」删除
     （capyclaw_open_session / conductor_spawn_subsession 2026-11-25 退休）。agent 来源保留；
     宿主 admit 端点仍只经 tabStore.admit(id, source) 直达真源，不得新增客户端中转。 */
  assert(/body\.source/.test(hostCode) && /tabStore\.admit\(body\.id, body\.source\)/.test(hostCode),
    'host admit 必须把合法来源直达真源 tabStore.admit(body.id, body.source)')
}

/* ==== 规则三（2026-11-25 用户新增）：正在运行的会话必进顶栏，宿主-only ==== */
{
  /* running 来源只由宿主 reconciler 写入；HTTP admit 端点拒客户端提交。 */
  assert(/body\.source === 'running'/.test(hostCode), 'host admit 端点必须拦截客户端提交的 running')
  assert(/createRunningReconcile/.test(hostCode), 'host 必须装配 running reconciler')
  assert(/tabStore\.admit\(id, 'running'\)/.test(hostCode), 'running reconciler 必须以 running 来源直写真源')
  /* reconciler 按真实 running 判定，不是「凡 live 就纳入」（与 session-watch 事故的本质区别）。 */
  assert(/reg\.get\(id\)/.test(runningCode) && /\.status === 'running'/.test(runningCode),
    'running 判定必须读 agents 注册表 get(id).status（宿主 Session 没有 getSnapshot）')
  assert(!/getSnapshot\(\)/.test(runningCode),
    'running 判定不得回退到 getSnapshot（2026-11-26 曾因此判活恒 false）')
  assert(/record\?\.live === false/.test(runningCode), '冷会话（live===false）必须排除')
  assert(/origin === 'subagent'/.test(runningCode), '子代理必须排除')
  /* 客户端不得提交 running（keeper/tabs 都只发人为来源）。 */
  assert(!/'running'/.test(keeperCode), 'keeper 客户端不得提交 running 来源')
  assert(!/'running'/.test(tabsCode), 'tabs 客户端不得提交 running 来源')
  /* 不得借规则三恢复「凡 live 就纳入」的 session-watch 形状。 */
  assert(!/createSessionWatch|session-watch/.test(runningCode), 'running reconciler 不得是 session-watch 复辟')
}

/* ==== 规则三扩展（2026-11-25 用户再授权）：父有运行中子代理也按 running 管理 ==== */
{
  /* 上卷：运行中子代理沿 parentSession 归到最近非子代理祖先；子代理自身仍不占顶栏。 */
  assert(/parentSession/.test(runningCode), 'reconciler 必须沿 parentSession 上卷运行中子代理')
  assert(/origin !== 'subagent'/.test(runningCode), '上卷终点必须是非子代理祖先')
  /* 只读 activity 投影（非第二份标签真源）：reconciler 产出、host state 附加下发。 */
  assert(/getActivity/.test(runningCode), 'reconciler 必须暴露 getActivity 供只读投影')
  assert(/activity: runningReconcile\.getActivity\(\)/.test(hostCode), 'host state 必须附加 activity 只读元数据')
  /* 客户端只消费 activity 画徽标/确认，不据此纳入标签（纳入仍宿主-only）。 */
  assert(/subagents/.test(keeperCode), 'keeper 必须合并投影 subagents 供展示')
  assert(/cst-sub/.test(tabsCode), 'tabs 必须画子代理数量徽标')
  assert(/subagents/.test(tabsCode), 'tabs 关闭确认/停止必须覆盖运行中子代理')
}

/* ==== tabs 薄 UI：只以人为来源转交；侧栏点开⇒默认固定（📌已删，2026-11-25） ==== */
{
  const calls = tabsCode.match(/keeper\.manage\([^)]*\)/g) || []
  assert(calls.length >= 3, 'tabs 必须有 open/create/侧栏委托 等至少三处显式人为纳入')
  for (const c of calls) {
    assert(/'user-open'|'user-create'/.test(c), 'tabs manage 只允许 user-open/user-create：' + c)
  }
  assert(!/keeper\.manage\([^)]*'agent'/.test(tabsCode), 'tabs 不得冒充 agent 来源')
  /* 📌「固定当前会话」按钮已删除（用户 2026-11-25 要求）：pin/bridge.pin/cst-pin 不得再存在。 */
  assert(!/function pin\(\)/.test(tabsCode), '📌 pin 函数必须已删除')
  assert(!/bridge\.pin\(\)/.test(tabsCode), 'bridge.pin 必须已删除')
  assert(!/cst-pin/.test(tabsCode), 'cst-pin 渲染必须已删除')
  /* 侧栏点开⇒默认固定：document 委托监听会话树行的显式点击/键盘（非 activeId 推断）。 */
  assert(/data-row-key\^="session:"/.test(tabsCode), '必须委托监听侧栏会话行 data-row-key="session:<id>"')
  assert(/addEventListener\('click'/.test(tabsCode) && /addEventListener\('keydown'/.test(tabsCode),
    '侧栏委托必须覆盖 click + Enter/Space 键盘')
}

/* ==== 关闭/留存与独立性：只人为关；不包装宿主新建语义 ==== */
{
  assert(/function unmanage/.test(keeperCode), 'keeper 必须有 unmanage（人为关闭唯一路径）')
  assert(/archiveSession/.test(keeperCode), '独立性闸②（关空白即归档）必须在')
  assert(!/installStartGate|cordis\.original/.test(keeperCode),
    'keeper 不得包装/monkey-patch 宿主 startSession（推断补丁已删）')
  /* 关闭不得自动新建（那是一种自动添加）。 */
  assert(!/startSession\(\)/.test(tabsCode.match(/function closeNow[\s\S]*?\n      \}/)?.[0] || ''),
    '关闭最后一个标签不得自动新建会话')
}

console.log('\n' + passed + ' rule-contract assertions passed (用户规则不变量)')