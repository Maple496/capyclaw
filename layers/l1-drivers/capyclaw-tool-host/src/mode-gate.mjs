/**
 * 会话模式锁 —— 工具面标准框架的强制闸（基础设施能力，非各套件自接）。
 *
 * 设计目标（用户诉求）：锁定一种工作模式（如 rsp）后，本会话只看得见、调得动
 * 该领域的工具；其余已注册能力（browser_* 等）从工具声明里消失，且即便被强行
 * 调用也在分发层硬拒。所有经 tool-host 注册的能力自动受此约束。
 *
 * 三道原生闸在此全部落地：
 *   · when（可见性）：registerWithDsh / bridge host 给每个领域工具挂 whenFor(name)，
 *     DSH 每步 resolve() 求值，false 同时从声明与分发中排除该工具。
 *   · guard（分发硬拒，兜底）：install(tools) 挂一个全局 ToolGuard，异领域调用返回
 *     denial。单调不可翻回，兜住任何绕过 when 的路径。
 *   · awareness（模型感知）：installPrompt(systemPrompt) 注册一个动态提示 section，
 *     每次组装按会话读锁状态，锁定即告知模型「主区工作台是唯一交付界面、用本领域
 *     工具、勿用文件工具绕过」。缺了这道闸，when/guard 只挡得住领域工具，模型仍会
 *     用无 domain 的内置文件工具（write/pwsh/office_*）绕过主区（2026-11-23 根因）。
 *
 * 领域来源：TOOL_META.domain（defineTool/defineCapability/createRegistry 声明）。
 * 存储真源：`@capyclaw/plugin-kit/store/session-state` 的会话状态文件（终生固化，无 unlock）。
 * 降级：无 sid / 未锁定 → 恒可见、不拒；状态文件读不到时按「未锁定」放行并告警一次。
 * 无 domain 的工具（conductor/capyclaw/框架核心 mode_*）恒可见，不受锁限制。
 *
 * 第四道闸（2026-11-28 起，默认关闭）：
 *   · catalog（按需加载）：领域工具不再一律常驻，冷工具交给 tool_search 按需召回。复用
 *     DSH 原生 deferLoading + tool-addition（见 tool-catalog.mjs）。它只推迟、不禁用，
 *     与 when 的职责严格分离：when=false 是真禁用，defer 只是「晚点进上下文」。
 *   · attention（注意力闸）：来自 Salvi 预印本 / FRITS 两阶段闸的实证——不是所有参数都值
 *     得进上下文。声明了 `attn` 的工具，在调用量证据表明它「细节没用上」之后收窄 schema
 *     描述并追加一行纠偏提示。它不改任何字段名与必填性（要好 JSON Schema 边界条件）。
 *
 * 第五道闸（2026-12-01 用户要求，默认开启）：工具面收窄（restrict）。
 *   · 用户诉求：「不要暴露无关的工具面，让每个被锁的任务只专注于自己所在领域的工具面」。
 *     前四道闸都只管领域工具（when/guard），内置文件工具（write/pwsh/office_*）照旧全可见，
 *     模型仍能绕开主区交付——2026-11-23 事故的根因。这道闸把整张面收窄。
 *   · 实现用 DSH 原生 tools.restrict({allow})（dsh-tools 的 per-scope 全局工具过滤，限制沿
 *     作用域向下继承、空 filter 与未知名字会抛错），不新增第二份领域真源：名单仍由
 *     work-store 会话锁 + declareTools 声明的领域推出。
 *   · 名单 = 地基（跨领域基础设施）∪ 本领域工具，与「当前真的注册了哪些全局工具」求交。
 *     地基刻意不含 write / edit / pwsh / office_*：它们是万能钥匙，能写文件、跑脚本、起浏览器，
 *     留着等于没封。代价是锁定会话不能跑构建/测试——那是工程活，不属于任何工作台领域。
 *   · 生效时机：agent/created（新会话与恢复会话）、agent/status 转 running（锁是本回合才认领的）、
 *     guard 首次见到已锁会话（兜住回合中途认领）、declareTools 之后（迟到的领域工具）。
 */

import { sessionState } from '@capyclaw/plugin-kit/store/session-state'
import { PLATFORM_SUBSTRATE_NAMES } from '@capyclaw/foundation/abi'
import { createToolCatalog } from './tool-catalog.mjs'

/**
 * @param {{ getWorkStore?: () => object|null, catalog?: { enabled?: boolean, neverDefer?: string[], minRate?: number, minExposed?: number } }} deps
 */
export function createModeGate({ getWorkStore, catalog: catalogConfig } = {}) {
  const catalogEnabled = catalogConfig?.enabled === true
  const catalog = catalogEnabled
    ? createToolCatalog({ neverDefer: catalogConfig?.neverDefer })
    : null
  /** 路由是否支持 deferLoading。
   *  catalog 启用时缺省视为支持：DSH 对不支持 deferLoading 的路由会把该标记剥掉、
   *  全部立即加载（见 tool-catalog.mjs 头注），不会出现工具消失；显式传
   *  `catalog.deferSupported:false` 可强制常驻，driver 也可在运行时用 setDeferSupport 覆盖。 */
  let deferSupported = catalogEnabled && catalogConfig?.deferSupported !== false
  /** 注意力闸的调用量证据：工具名 → 被调用次数（process 级）。 */
  const attentionUsage = new Map()
  const domainByTool = new Map()   // 原生工具名 → domain
  const domainBySuite = new Map()  // 套件名 → domain（描述符发现面按 suite 兜底）
  const lockCache = new Map()      // sid → kind（锁终生固化，一旦落定永不变更，可缓存）
  /* 未锁定是「此刻可被任一方认领」的易变判断：只在存储提供写版本号（session-state.version）
   * 时缓存，并随版本变化失效——同一 agent step 里多个工具不再重复读盘，又不会把
   * 「稍后被认领」误判成未锁定。没有版本号的测试/自定义存储不缓存。 */
  const unlockedCache = new Map()  // sid → 判定未锁定时的 store version
  /* 能力路由卡（2026-11-26 用户规范「让大家第一时间发现自己的工具、更准确选择工具」）：
   * domain → card。各套件在注册工具面时声明；未锁定会话把它渲染成系统提示里的路由表，
   * 模型据此把用户的话对上领域、再挑工具，不必靠逐个工具描述去猜。
   * 一个进程里所有套件共享同一张表（modeGate 是服务级单实例），故天然是跨套件汇总。 */
  const routings = new Map()
  const routingWarned = new Set()  // 已提示过「缺路由卡」的领域（避免每次注册都刷日志）
  // 规范工作模式种类：套件尚未 declare 时的兜底白名单（保证加载顺序鲁棒）；
  // 运行时与已注册 domain 取并集，容纳新增套件。防止拼错的 kind 把会话终生锁进
  // 一个没有任何工具的域（会话砖化）。
  const CANONICAL_KINDS = ['rsp', 'browser', 'ppt', 'canvas', 'capyclaw', 'works']

  /* ===== 工具面收窄（restrict，见文件头「第五道闸」）=====
   * 地基工具：任何领域的会话都要用的跨领域基础设施。这份清单是**唯一**的一份——when / guard /
   * restrict / 感知文本都从它取，不要在套件里另写一份「我还能用什么」。
   * 平台工具的名字与地基归属登记在 `@capyclaw/foundation/abi` 的 PLATFORM_TOOLS（单一真源），
   * 这里只展开其中 substrate:true 的部分，不重复写字面量；命名空间由
   * `npm run check:platform-tools` 守着（领域套件不得注册 file_* / capyclaw_* 同名工具）。
   * 刻意不含：write / edit / pwsh（万能钥匙，能写文件、跑脚本、起浏览器，留着等于没封）、
   * office_*（历史绕过路径）、mode_lock（锁终生固化，锁完不再需要）、各领域工具。 */
  const SUBSTRATE_TOOLS = Object.freeze([
    'read', 'grep', 'glob',
    ...PLATFORM_SUBSTRATE_NAMES,
    'todo_write', 'compress', 'decompress', 'search_context', 'acp_status',
    'skill', 'present', 'ask_user_question',
    'subagent', 'subagent_fork', 'send_message', 'list_agents',
    'mode_status', 'tool_search',
    'web_search', 'web_fetch',
  ])
  const surfaceByAgent = new Map()   // agent key → { agent, kind, signature, dispose }
  const surfaceWarned = new Set()    // 收窄失败已告警的 agent（只告警一次）
  let toolsRef = null
  let agentHooksInstalled = false
  const agentHookDisposers = []
  let surfaceRefreshScheduled = false
  const pendingRefreshDomains = new Set()

  let guardInstalled = false
  const guardDisposers = []
  let coreToolsRegistered = false
  const coreDisposers = []
  let installRefs = 0              // 安装方引用计数（见 install 注释）
  let promptInstalled = false      // 感知闸：动态提示 section 是否已注册
  const promptDisposers = []
  let promptRefs = 0               // 感知闸安装方引用计数（与 install 同语义）


  /** 会话状态模块按需加载：注入的解析器优先（测试/嵌入场景），否则用 plugin-kit 的共享实现。 */
  function store() {
    if (typeof getWorkStore === 'function') {
      try {
        const injected = getWorkStore()
        if (injected) return injected
      } catch { /* 注入方抛错时退回模块实现，不让「注入坏了」变成「锁不存在」 */ }
    }
    try { return sessionState() } catch { return null }
  }

  /** 取调用现场的会话 id。when / guard / systemPrompt / 描述符过滤四个入口拿到的 context
   *  形状并不完全一致（agent.session / session / sessionId），少认一种形状的代价不是「报错」
   *  而是「锁看起来不存在」——所有领域工具一起放行，且没有任何日志。
   *  2026-11-27 会话实测（session-13249a4b，turn 4 step 13 模型切换后）：18 个 browser_*
   *  工具在已锁 ppt 的会话里被重新加回工具面、下一个 turn 又消失，正是这类静默放行。
   *  故四个入口统一走这里，形状兼容写在唯一一处。 */
  function sessionIdOf(context) {
    if (!context) return ''
    const asId = (value) => {
      if (typeof value === 'string') return value
      if (value && typeof value.id === 'string') return value.id
      return ''
    }
    return asId(context.agent?.session) || asId(context.session) || asId(context.sessionId) || asId(context.agent?.sessionId)
  }

  const storeWarned = new Set()  // 读锁抛错的会话（只告警一次，避免每步刷日志）

  /** 当前会话锁定的工作模式 kind；未锁定/底座缺席/无 sid → null。 */
  function modeOf(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return null
    if (lockCache.has(sid)) return lockCache.get(sid)
    const ws = store()
    if (!ws || typeof ws.getSessionMode !== 'function') return null
    const wsVersion = typeof ws.version === 'function' ? ws.version() : null
    if (wsVersion !== null && unlockedCache.get(sid) === wsVersion) return null
    let rec = null
    try {
      rec = ws.getSessionMode(sid)
    } catch (err) {
      /* 读锁失败 = 此刻判定不出锁。以前这里静默 return null，等于把「读不到」判成
       * 「没锁」，所有领域工具一起放行。锁是终生固化且只写一次的，读失败几乎只有底座
       * 瞬时故障一种原因，所以：告警一次，让这种放行至少留下痕迹。 */
      if (!storeWarned.has(sid)) {
        storeWarned.add(sid)
        console.warn(`[tool-host] 读会话模式锁失败（sid=${sid}）：本次按「未锁定」放行；锁是终生固化的，底座恢复后自动生效。`, err?.message || err)
      }
      return null
    }
    const kind = rec && rec.kind ? String(rec.kind) : null
    if (kind) { lockCache.set(sid, kind); unlockedCache.delete(sid) } // 已落定的锁终生有效
    else if (wsVersion !== null) unlockedCache.set(sid, wsVersion)
    return kind
  }

  /** 领域工具在指定会话里是否可见。无 domain / 未锁定 / 同领域 → 可见。 */
  function isVisible(domain, sessionId) {
    if (!domain) return true
    const lock = modeOf(sessionId)
    return !lock || domain === lock
  }

  /* ===== 工具面收窄：名单构造与逐 agent 应用（第五道闸）===== */

  /** agent 的稳定 key（agent.id 就是会话 id；恢复会话时对象会重建，故一律走 id）。 */
  function agentKeyOf(agent) {
    return String(agent?.id || sessionIdOf(agent) || '')
  }

  /**
   * 当前真的注册了哪些全局工具。用 tools.definitions() 的无 scope 视图：它读的是全局层，
   * 不受任何 restrict 影响。restrict({allow}) 遇到未知名字会直接抛错，所以名单必须先与它求交
   * （某些部署没装 office_* / gateway_*，硬编码名字会把整次收窄变成异常）。
   * @param {object} tools DSH tools 服务
   * @returns {Set<string>|null} 读不到（底座形状不符）→ null
   */
  function knownToolNames(tools) {
    try {
      const defs = typeof tools?.definitions === 'function' ? tools.definitions() : null
      if (!Array.isArray(defs)) return null
      const names = new Set()
      for (const def of defs) {
        const name = String(def?.name || '')
        if (name) names.add(name)
      }
      return names
    } catch { return null }
  }

  /**
   * 某领域会话的允许名单：地基 ∪ 本领域已声明的工具，与真实注册名求交。
   * @param {string} kind 会话锁定的领域
   * @param {Set<string>|null} knownNames knownToolNames 的结果
   * @returns {string[]} 排序后的工具名
   */
  function allowListFor(kind, knownNames) {
    const k = String(kind || '').trim()
    if (!k || !knownNames) return []
    const allow = new Set()
    for (const name of SUBSTRATE_TOOLS) if (knownNames.has(name)) allow.add(name)
    for (const [name, domain] of domainByTool) {
      if (domain === k && knownNames.has(name)) allow.add(name)
    }
    return [...allow].sort()
  }

  /**
   * 让某个 agent 的工具面与它的锁一致（幂等：名单没变就不动）。
   *
   * 只对**已锁定**会话生效：未锁定 → 不调 restrict，全工具面保持不变（与既有行为逐字节一致）。
   * restrict 必须从 agent 自己的作用域调用（agent.ctx.tools），否则会屏蔽所有 agent。
   * @param {object} agent 运行时 agent（带 .ctx 与 .session）
   * @returns {boolean} 是否真的应用/更新了一次限制
   */
  function syncAgentSurface(agent) {
    const tools = toolsRef
    if (!agent || !tools) return false
    const scoped = agent.ctx?.tools
    if (!scoped || typeof scoped.restrict !== 'function') return false
    const key = agentKeyOf(agent)
    if (!key) return false
    const kind = modeOf(sessionIdOf(agent))
    if (!kind) return false
    const allow = allowListFor(kind, knownToolNames(tools))
    /* 空名单 = 构造失败（底座形状不符/一个工具都没注册）。宁可不收窄，也不能把会话封死成
     * 「一个工具都没有」——那是砖化，比放行危险得多。 */
    if (allow.length === 0) return false
    const signature = allow.join('\n')
    const prev = surfaceByAgent.get(key)
    if (prev && prev.kind === kind) {
      /* 同一把锁下**只许变大**。原因不是洁癖：`restrict` 的生效点在分发路径上，
       * 只要在一步之内换了限制层，同批次还没跑完的调用就会被身份校验判成
       * 「unknown tool」——2026-12-01 实测一个会话连续 4 次 unknown tool，模型只看到
       * 工具凭空消失，完全无法自洽。所以签名不同不足以重新应用，得真的多出工具才行。 */
      const prevNames = new Set(prev.signature ? prev.signature.split('\n') : [])
      const grown = allow.some((n) => !prevNames.has(n))
      if (!grown) return false
    }
    try {
      if (prev) { try { prev.dispose?.() } catch { /* 作用域已回收 */ } }
      const dispose = scoped.restrict({ allow })
      surfaceByAgent.set(key, { agent, kind, signature, dispose: typeof dispose === 'function' ? dispose : null })
      return true
    } catch (err) {
      if (!surfaceWarned.has(key)) {
        surfaceWarned.add(key)
        console.warn(`[tool-host] 收窄会话「${key}」的工具面失败（按「不收窄」继续，when/guard 仍然生效）：`, err?.message || err)
      }
      return false
    }
  }

  /** agent 销毁时丢掉记录并**释放限制层**（只删 Map 不 dispose 会留下生效中的旧层：
 *  同名会话恢复/重建时会叠上一层新的，旧的永远拆不掉）。作用域已被底座回收时 dispose
 *  抛错属正常，吞掉即可。 */
  function releaseAgentSurface(agent) {
    const key = agentKeyOf(agent)
    if (!key) return
    const prev = surfaceByAgent.get(key)
    if (prev) { try { prev.dispose?.() } catch { /* 作用域已回收 */ } }
    surfaceByAgent.delete(key)
    surfaceWarned.delete(key)
  }

  /**
   * 迟到的领域工具注册完再刷新一次。declareTools 在 register 之前调用，若当场重算，
   * 新工具还没进注册表；用微任务等到本轮同步注册（registerWithDsh 的注册循环）全部落定。
   */
  function scheduleSurfaceRefresh(domain) {
    const d = String(domain || '')
    if (!d || !surfaceByAgent.size) return
    pendingRefreshDomains.add(d)
    if (surfaceRefreshScheduled) return
    surfaceRefreshScheduled = true
    const run = () => {
      surfaceRefreshScheduled = false
      const pending = new Set(pendingRefreshDomains)
      pendingRefreshDomains.clear()
      for (const entry of [...surfaceByAgent.values()]) {
        if (pending.has(entry.kind)) syncAgentSurface(entry.agent)
      }
    }
    if (typeof queueMicrotask === 'function') queueMicrotask(run)
    else Promise.resolve().then(run)
  }

  /** 声明一组工具属于某领域（registerWithDsh / bridge host 注册时调用）。 */
  function declareTools(domain, names = [], suite = domain) {
    const d = String(domain || '').trim()
    if (!d) return
    for (const name of names || []) {
      if (name) domainByTool.set(String(name), d)
    }
    if (suite) domainBySuite.set(String(suite), d)
    /* 已收窄的会话里，迟到的领域工具必须补进名单（否则它永远不会出现在工具面上）。 */
    scheduleSurfaceRefresh(d)
  }

  /** 某工具的领域；未声明 → ''（恒可见）。 */
  function domainOf(name) {
    return domainByTool.get(String(name)) || ''
  }

  /* ===== 工具目录（按需加载）与注意力闸 =====
   * 两者都只在「有 catalog 配置」时生效；catalog 未启用时 register() 原样注册，
   * 与 2026-11-27 之前的行为逐字节一致（零回归）。 */

  /**
   * 告诉闸：当前路由是否支持 deferLoading（driver 用模型目录的 toolUpdate 判定）。
   * 不支持（如 deepseek-v4-pro 未声明 addition-only）⇒ 一律常驻。
   * @param {boolean} supported
   */
  function setDeferSupport(supported) {
    deferSupported = supported === true
  }

  /** catalog 是否真的在推迟工具（配置开启 + 路由支持）。 */
  function catalogActive() {
    return !!catalog && deferSupported
  }

  /** 注意力闸调用量证据：某工具被调用了几次（process 级、不落盘）。 */
  function noteExecution(name) {
    const key = String(name || '')
    if (!key) return
    attentionUsage.set(key, (attentionUsage.get(key) || 0) + 1)
    /* 历史先验对真实用量让位：一旦某工具在本进程被真实用过，它就证明自己该常驻。 */
    if (catalog && catalog.entryOf(key) && !catalog.isResident(key)) {
      catalog.declare({ ...catalog.entryOf(key) }, { resident: true })
    }
  }

  /**
   * 注册时决定「这个工具要不要挂 deferLoading」。
   * 判断顺序（每一条都朝「常驻」收敛，见 tool-catalog.mjs 不变量 2）：
   *   1. catalog 未启用 / 路由不支持 → 常驻
   *   2. 没有领域（内置文件工具、subagent、job 等通用基建）→ 常驻：它们不属于任何套件，
   *      按需装载它们等于给每条路加一次检索，得不偿失
   *   3. 会话已锁定该领域 → 常驻（本会话主战场）
   *   4. 历史先验判热 → 常驻；判冷或样本不足 → 推迟
   * @param {{name: string, description?: string, parameters?: unknown}} tool 已命名空间化的工具定义
   * @param {string} domain
   * @param {string} sessionId 注册现场的会话（可能是空串）
   * @returns {boolean} 是否推迟
   */
  function shouldDefer(tool, domain, sessionId) {
    if (!catalogActive()) return false
    const name = String(tool?.name || '')
    if (!name || !domain) return false
    const entry = { name, description: tool.description, parameters: tool.parameters, domain }
    catalog.declare(entry)
    const lock = modeOf(sessionId)
    if (lock && lock === domain) {
      catalog.declare(entry, { resident: true })
      return false
    }
    if (catalog.isResident(name)) return false
    const { hot, cold } = catalog.hotTools(
      Number.isFinite(catalogConfig?.minRate) ? catalogConfig.minRate : 0.2,
      Number.isFinite(catalogConfig?.minExposed) ? catalogConfig.minExposed : 3,
    )
    /* 只有「有证据的冷工具」才推迟；样本不足（unknown）一律常驻——宁可少省 token，
     * 也不能把一个可能很常用的工具藏起来，让模型每次多走一次检索。 */
    return cold.includes(name)
  }

  /**
   * 检索被推迟的工具并让它们常驻（= 下一轮 tool-addition 把它们送进工具面）。
   * @param {string} query
   * @param {{limit?: number, domain?: string, sessionId?: string}} [options]
   */
  function searchTools(query, { limit = 8, domain = '', sessionId = '' } = {}) {
    if (!catalog) return { enabled: false, results: [], note: '工具目录未启用（config.catalog.enabled=false），全部工具都已常驻，不需要检索。' }
    if (!deferSupported) return { enabled: false, results: [], note: '当前模型路由不支持按需加载，全部工具已常驻。' }
    const lock = modeOf(sessionId)
    const hits = catalog.search(query, { limit, domain: lock && !domain ? lock : domain })
    const promoted = []
    for (const hit of hits) {
      const entry = catalog.entryOf(hit.name)
      if (entry && !hit.resident) {
        catalog.declare({ ...entry }, { resident: true })
        promoted.push(hit.name)
      }
    }
    return { enabled: true, results: hits, promoted, stats: catalog.stats() }
  }

  /**
   * 注册时的工具定义投影：注意力闸收窄 + 按需加载标记。
   * @param {{name: string, description?: string, parameters?: unknown, attn?: object}} tool
   * @param {string} sessionId
   * @returns {{definition: object, defer: boolean}}
   */
  function projectDefinition(tool, sessionId) {
    const name = String(tool?.name || '')
    const domain = domainOf(name)
    const defer = shouldDefer(tool, domain, sessionId)
    const definition = catalogEnabled && tool?.attn && typeof tool.attn === 'object'
      ? applyAttention(tool, attentionUsage.get(name) || 0)
      : tool
    return { definition, defer }
  }

  /**
   * 注意力闸：把「细节没被用上」的工具收窄。
   *
   * 依据：Salvi 预印本（描述工程是零训练干预，但收益依模型而异、对某些模型反而 -7 分）；
   * FRITS 两阶段闸（工具受限后端到端反而快至 24%）。所以这里**不整体扩写描述**，只在
   * 有调用量证据时把「已固化参数」压成一个枚举说明，并追加一行「先用无参数调用看用途」。
   *
   * 硬约束：只改 description，不删字段、不改 required、不改 anyOf —— 运行时校验与既有
   * 调用方逐字节不变（要好 JSON Schema 边界条件）。
   * @param {{name: string, description?: string, parameters?: any, attn?: {params?: string[], useWhen?: string, defaultFirst?: boolean, minCalls?: number}}} tool
   * @param {number} calls 该工具在本进程被调用的次数
   * @returns {object} 投影后的定义（不修改入参）
   */
  function applyAttention(tool, calls) {
    const attn = tool.attn || {}
    const minCalls = Number.isFinite(attn.minCalls) ? attn.minCalls : 1
    if (calls < minCalls) return tool
    const params = Array.isArray(attn.params) ? attn.params.filter((p) => typeof p === 'string' && p) : []
    const parameters = tool.parameters && typeof tool.parameters === 'object'
      ? { ...tool.parameters, properties: { ...(tool.parameters.properties || {}) } }
      : tool.parameters
    const fixed = []
    if (parameters && parameters.properties) {
      for (const key of params) {
        if (parameters.properties[key]) {
          fixed.push({ key, schema: parameters.properties[key] })
          delete parameters.properties[key]
        }
      }
      if (Array.isArray(parameters.required)) {
        parameters.required = parameters.required.filter((key) => !fixed.some((f) => f.key === key))
      }
    }
    const lines = [String(tool.description || '')]
    if (attn.useWhen) lines.push(`用法要点：${attn.useWhen}`)
    if (fixed.length > 0) {
      const noun = fixed.map((f) => `\`${f.key}\`（${String(f.schema?.description || '已固化').replace(/\s+/g, ' ')}）`).join('、')
      lines.push(`已固化参数（不在此 schema 中，调用时省略即可）：${noun}。确需改动时直接传该字段，未声明的字段会被忽略。`)
    }
    if (attn.defaultFirst) lines.push('先用无参数调用它，看返回的用法说明再决定下一步。')
    return { ...tool, description: lines.filter(Boolean).join('\n'), parameters }
  }

  /** 当前可用的工作模式种类（规范白名单 ∪ 已注册 domain），排序去重。 */
  function knownKinds() {
    const set = new Set(CANONICAL_KINDS)
    for (const d of domainBySuite.values()) set.add(d)
    for (const d of domainByTool.values()) set.add(d)
    return [...set].sort()
  }

  /** kind 是否为已知工作模式（语义校验，防砖化）。 */
  function isKnownKind(kind) {
    return knownKinds().includes(String(kind || ''))
  }

  /** 路由卡规范化：whenToUse 是必填项（没有它的卡等于没说什么时候用）。 */
  function normalizeRouting(card) {
    if (!card || typeof card !== 'object') return null
    const text = (value) => String(value == null ? '' : value).trim()
    const list = (value) => (Array.isArray(value) ? value.map(text).filter(Boolean) : [])
    const whenToUse = text(card.whenToUse)
    if (!whenToUse) return null
    return {
      title: text(card.title),
      whenToUse,
      triggers: list(card.triggers),
      entryTools: list(card.entryTools),
      notFor: list(card.notFor),
      skill: text(card.skill),
      order: Number.isFinite(card.order) ? card.order : 500,
    }
  }

  /**
   * 声明某领域的路由卡（幂等；同一领域重复声明以最后一次为准）。
   * 套件在注册工具面时调用，写法见 docs/能力路由规范.md。
   * @returns {boolean} 是否采纳（缺 whenToUse 的卡不采纳）
   */
  function declareRouting(domain, card) {
    const d = String(domain || '').trim()
    if (!d) return false
    const normalized = normalizeRouting(card)
    if (!normalized) {
      if (!routingWarned.has(`invalid:${d}`)) {
        routingWarned.add(`invalid:${d}`)
        console.warn(`[tool-host] 领域「${d}」的路由卡缺少 whenToUse，未采纳（见 docs/能力路由规范.md）`)
      }
      return false
    }
    routings.set(d, normalized)
    return true
  }

  /** 该领域是否已声明路由卡。 */
  function hasRouting(domain) {
    return routings.has(String(domain || '').trim())
  }

  /** 已声明的路由卡（按 order、领域名排序），供工具面/测试读取。 */
  function routingList() {
    return [...routings.entries()]
      .sort((a, b) => (a[1].order - b[1].order) || a[0].localeCompare(b[0]))
      .map(([domain, card]) => ({ domain, ...card }))
  }

  /**
   * 未锁定会话的能力路由表文本：告诉模型「有哪些领域、各自管什么、从哪个工具起步、
   * 什么不属于它」。空表返回 ''（空 section 自动消失，零开销）。
   */
  function routingText() {
    const list = routingList()
    if (!list.length) return ''
    const lines = [
      '【能力路由表】本会话尚未锁定工作模式。下表是当前可用的工作领域（各由对应套件提供）；动手前先按用户的话把它们对上号，再挑工具：',
    ]
    for (const card of list) {
      let line = `- ${card.domain}`
      if (card.title) line += `（${card.title}）`
      line += `：${card.whenToUse}`
      if (card.triggers.length) line += ` 触发说法：${card.triggers.join(' / ')}`
      if (card.entryTools.length) line += ` 入口工具：${card.entryTools.join(' → ')}`
      if (card.skill) line += ` 先加载技能：${card.skill}`
      if (card.notFor.length) line += ` 不适用：${card.notFor.join('、')}`
      lines.push(line)
    }
    lines.push(
      '选择规则：',
      '1. 任务落在某个领域时，直接用该领域工具完成，并从它的入口工具起步；不要用 shell / 通用文件工具去「模拟」该领域的界面动作（GUI 类动作的成败只能由该领域自己的观察工具确认，退出码/进程表不算证据）。',
      '2. 想让本会话只保留某个领域的工具面，可 mode_lock(\'<kind>\')；锁终生固化、不可解锁，确认后才用。',
      '3. 表里没有的领域 = 该套件未安装或未启用：不要臆造工具名，也不要假装调用过。',
    )
    return lines.join('\n')
  }

  /**
   * DSH register 的 when 条件。未声明领域的工具返回 undefined（不挂 when，恒可见，
   * 也避免给内置/核心工具增加每步求值开销）。
   * @returns {((context: object) => boolean)|undefined}
   */
  function whenFor(name) {
    const domain = domainOf(name)
    if (!domain) return undefined
    return (context) => isVisible(domain, sessionIdOf(context))
  }

  /**
   * 全局 ToolGuard（分发硬拒兜底）。非领域工具立即放行（不读 store，内置工具零开销）；
   * 领域工具在异领域锁定的会话里返回 denial。
   * @returns {{reason: string, info: object}|undefined}
   */
  function guard(execution) {
    const name = execution?.name
    const domain = domainByTool.get(String(name))
    /* 兜底探锁**不在这里改工具面**：guard 跑在分发路径上，一步之内换 restrict 层会让
     * 同批次（乃至本次）调用的身份校验判成「unknown tool」——2026-12-01 实测连吃 4 次
     * `unknown tool`，模型只看到工具凭空消失。探锁只做「读到锁就记下来、给出正确的拒绝
     * 文案」，工具面统一在回合边界（agent/created、status 转 running、mode_lock 认领后的
     * 微任务）收窄，那些时点不会打断任何在飞的调用。 */
    if (domain) {
      const lock = modeOf(sessionIdOf(execution))
      if (lock && domain !== lock) {
        return {
          /* 拒绝文案不只说「不行」，还要说「现在该怎么走」——模型在这一步唯一需要知道
           * 的是下一步动作。旧文案只说「请新开一个会话」，而本会话的上下文（用户的话、
           * 已生成的产物）全都在这里，另起一个会话等于全丢；正确出路是派子代理
           * （2026-11-27 实测 session-7fa2abbc：模型撞墙后确实改走 subagent 才发出去信）。 */
          reason: `本会话已锁定为「${lock}」工作模式，「${name}」属于「${domain}」领域，已被框架屏蔽。`
            + `请只用「${lock}」领域的工具完成任务；确需其他领域，用 subagent / subagent_fork 派一个子代理去做——`
            + `派发 prompt 的第一行写「【领域】<name>」（只读/检索/计算，不需要任何领域能力时写「【领域】none」）。`
            + `只有在要把整个会话都换成另一个领域时，才新开一个会话。`,
          info: { name: 'SessionModeLocked', code: 'SESSION_MODE_LOCKED', reason: `locked to ${lock}, tool domain ${domain}` },
        }
      }
    }
    return undefined
  }

  /** 框架核心工具 mode_lock / mode_status（无领域，恒可见）——显式锁定入口与状态查询。
   *  存储经 modeGate 的 getWorkStore 解析（不依赖插件 ctx），故可在任何 tools 就绪时机注册。 */
  function coreTools() {
    const textRender = (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
    const OUTPUT_SCHEMA = { type: 'object', additionalProperties: true }
    const modeLock = {
      name: 'mode_lock',
      description: '把当前会话锁定到一种工作模式（领域），如 rsp/browser/ppt/canvas。锁定后本会话只看得见、调得动该领域的工具，'
        + '其余领域能力被框架从工具面屏蔽并在分发层硬拒。锁终生固化、不可解锁。'
        + '需要其他领域时用 subagent 派子代理（第一行写「【领域】<name>」），不要新开会话重来。',
      parameters: {
        type: 'object',
        properties: { kind: { type: 'string', description: '要锁定的工作模式/领域，如 rsp、browser、ppt、canvas' } },
        required: ['kind'],
        additionalProperties: false,
      },
      output: { schema: OUTPUT_SCHEMA, render: textRender },
      execute: async (args, exec) => {
        const kind = String(args?.kind || '').trim()
        if (!kind) return { ok: false, error: '需要 kind（要锁定的工作模式/领域）' }
        if (!isKnownKind(kind)) {
          return { ok: false, error: `未知的工作模式「${kind}」，未锁定。`, validKinds: knownKinds() }
        }
        const sid = exec?.agent?.session?.id
        if (!sid) return { ok: false, error: '无法识别当前会话，不能锁定' }
        const ws = store()
        if (!ws || typeof ws.claimSessionMode !== 'function') return { ok: false, error: '会话状态存储不可用，无法锁定' }
        const res = ws.claimSessionMode(sid, kind, 'mode-lock', { explicit: true })
        if (res && res.ok === false) {
          return { ok: false, lockedTo: res.lockedTo, error: `本会话已固化为「${res.lockedTo}」模式，不能改为「${kind}」。需要 ${kind} 时用 subagent 派子代理（第一行写「【领域】${kind}」）。` }
        }
        /* 锁刚落定就收窄工具面：本步的 tool 集已经解析过，但下一步起 write/pwsh/office_* 等
         * 通用工具就从工具面上消失了（否则要等到下一个 turn 的 agent/status）。 */
        syncAgentSurface(exec?.agent)
        return {
          ok: true, kind: res.kind, fresh: !!res.fresh, explicit: true,
          message: res.fresh ? `已锁定为「${res.kind}」工作模式，本会话此后只用该领域工具。` : `本会话已处于「${res.kind}」工作模式。`,
        }
      },
    }
    const modeStatus = {
      name: 'mode_status',
      description: '查询当前会话的工作模式锁状态：是否锁定、锁定到哪个领域、由谁何时认领。未锁定时所有领域工具可见。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: OUTPUT_SCHEMA, render: textRender },
      execute: async (_args, exec) => {
        const sid = exec?.agent?.session?.id
        const ws = store()
        if (!ws || typeof ws.getSessionMode !== 'function') return { locked: false, reason: '会话状态存储不可用' }
        if (!sid) return { locked: false, reason: '无法识别当前会话' }
        const rec = ws.getSessionMode(sid)
        if (!rec) return { locked: false, kind: null, message: '本会话未锁定工作模式，所有领域工具可见。' }
        return {
          locked: true, kind: rec.kind, claimedBy: rec.claimedBy || '', claimedAt: rec.claimedAt || '', explicit: !!rec.explicit,
          message: `本会话已锁定为「${rec.kind}」工作模式，其余领域工具已被屏蔽。`,
        }
      },
    }
    /* 按需加载入口（只在工具目录真的在推迟工具时才注册：不开目录的部署里，模型不应
     * 看到一个永远返回「都已常驻」的工具）。语义刻意与「看到工具」对齐：命中即常驻，
     * 下一步它的定义就进工具面——检索本身就是加载动作，没有第二个确认步骤。 */
    const toolSearch = {
      name: 'tool_search',
      description: '在领域的按需工具目录里检索工具：描述你要做的事（自然语言或工具名片段），'
        + '返回最相关的工具名、一行用途与所属领域；命中的工具会立即进入本会话工具面，下一步就能调用。'
        + '工具面里没找到合适的工具时先用它，不要凭记忆臆造工具名，也不要退回 shell 去模拟领域动作。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要检索的内容：用户任务的意图描述，或工具名/参数名片段' },
          limit: { type: 'integer', description: '最多返回几个（默认 8，上限 20）' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: { schema: OUTPUT_SCHEMA, render: textRender },
      execute: async (args, exec) => {
        const query = String(args?.query || '').trim()
        if (!query) return { ok: false, error: '需要 query（要检索的意图或工具名片段）' }
        const limit = Math.min(20, Math.max(1, Number(args?.limit) || 8))
        return searchTools(query, { limit, sessionId: exec?.agent?.session?.id || '' })
      },
    }
    return catalogActive() ? [modeLock, modeStatus, toolSearch] : [modeLock, modeStatus]
  }

  /** 把 guard + 核心锁定工具挂到 DSH tools 服务（幂等）。每个套件在 tools 就绪时都会调用，
   *  故核心工具注册不依赖 tool-host driver apply 那一刻 tools 是否已就绪（加载顺序鲁棒）。返回 disposer。
   *  引用计数：多个安装方（driver apply / 各套件 registerWithDsh）共享同一份核心注册，
   *  任一安装方卸载只减引用；最后一个释放才真正摘 guard + 核心工具，避免「丢 disposer」泄漏
   *  与「先卸载者拆掉幸存者底座」两种事故。 */
  function install(tools, ctx) {
    if (!tools) return () => {}
    toolsRef = tools
    if (!guardInstalled && typeof tools.guard === 'function') {
      try {
        const dispose = tools.guard(guard)
        if (typeof dispose === 'function') guardDisposers.push(dispose)
        guardInstalled = true
      } catch { /* 底座不支持 guard 时降级：仅 when 生效 */ }
    }
    if (!coreToolsRegistered && typeof tools.register === 'function') {
      for (const tool of coreTools()) {
        try {
          const d = tools.register(tool)
          if (typeof d === 'function') coreDisposers.push(d)
        } catch (err) {
          console.warn(`[tool-host] 注册核心工具 ${tool.name} 失败:`, err?.message || err)
        }
      }
      coreToolsRegistered = true
    }
    /* agent 生命周期钩子（工具面收窄的生效时机）。只挂一次：install 会被 driver 与每个套件
     * 重复调用（引用计数），钩子重复挂会重复 restrict。缺 ctx 时降级——仍可由 mode_lock 与
     * guard 首次探锁触发收窄，只是新会话/恢复会话要等到第一次工具调用才收窄。 */
    if (!agentHooksInstalled && ctx && typeof ctx.on === 'function') {
      const hooks = [
        ['agent/created', (payload) => { syncAgentSurface(payload?.agent) }],
        ['agent/status', (payload) => {
          const key = agentKeyOf(payload?.agent)
          if (payload?.status === 'running') syncAgentSurface(payload?.agent)
        }],
        ['agent/disposed', (payload) => { releaseAgentSurface(payload?.agent) }],
      ]
      try {
        for (const [event, handler] of hooks) {
          const dispose = ctx.on(event, handler)
          if (typeof dispose === 'function') agentHookDisposers.push(dispose)
        }
        agentHooksInstalled = true
      } catch (err) {
        console.warn('[tool-host] 挂 agent 生命周期钩子失败（工具面收窄降级为按需触发）：', err?.message || err)
      }
    }
    installRefs++
    let released = false
    return () => {
      if (released) return
      released = true
      installRefs--
      if (installRefs > 0) return
      for (const dispose of guardDisposers.splice(0)) {
        try { dispose() } catch { /* 忽略重复释放 */ }
      }
      for (const dispose of coreDisposers.splice(0)) {
        try { dispose() } catch { /* 忽略重复释放 */ }
      }
      for (const dispose of agentHookDisposers.splice(0)) {
        try { dispose() } catch { /* 忽略重复释放 */ }
      }
      for (const entry of surfaceByAgent.values()) {
        try { entry.dispose?.() } catch { /* 作用域已回收 */ }
      }
      surfaceByAgent.clear()
      surfaceWarned.clear()
      toolsRef = null
      agentHooksInstalled = false
      guardInstalled = false
      coreToolsRegistered = false
    }
  }

  /**
   * 感知闸文本：锁定会话里注入系统提示，让模型知道主区工作台的存在与唯一交付地位。
   * 只约束「工作台内容任务」的交付路径，不禁止为修插件/查资料等元任务读文件。
   */
  /*
   * 文本只陈述事实，不按 kind 拼名字。
   *
   * 历史事故（2026-11-30，session-bd22f09f）：旧实现写「必须用 ${kind}_* 专用工具（先加载
   * ${kind} 相关 skill）」。锁 kind 是「unkernel」时，这句话指向不存在的 `unkernel_*` 工具体
   * 与不存在的 `unkernel` 技能；模型先试 skill、再猜前缀、再翻产物源码找工具名，最后自己写
   * PowerShell 经 MCP 绕过去——白烧 8 步，还差点被当成「工具不在」的证据。名字要来自路由卡
   * （单一真源），拿不到卡就明说「以工具列表为准」，绝不替套件编前缀。
   */
  function awarenessText(kind) {
    const card = routings.get(String(kind || '').trim())
    const lines = [
      `【会话工作模式锁】本会话已锁定为「${kind}」工作模式：其余领域的能力已被框架从工具面屏蔽，并在分发层硬拒。`,
    ]
    if (card) {
      lines.push(`- 领域：${card.title || kind}`)
      lines.push(`- 该领域管什么：${card.whenToUse}`)
      lines.push(card.entryTools.length
        ? `- 入口工具：${card.entryTools.join(' / ')}——工具名就是这些，不存在「${kind}_*」这种前缀。`
        : '- 入口工具：见当前工具列表。')
      if (card.skill) lines.push(`- 动手前先加载技能：${card.skill}`)
      if (card.notFor.length) lines.push(`- 不适用：${card.notFor.join('、')}`)
    } else {
      lines.push(`- 该领域没有声明路由卡：能用的工具就是当前工具列表里的那些，以列表为准；不要假设存在「${kind}_*」前缀的工具或同名技能。`)
    }
    lines.push('- 工具面：本会话的工具已收窄到「本领域工具 + 跨领域地基」（读写文件、检索、文件中心、任务清单、上下文压缩、加载技能、交付展示、派发子代理、联网检索）。write / edit / pwsh / office_* 这类通用工具已不在工具面上，调用会被分发层硬拒——不要凭记忆试它们。')
    lines.push('- 交付走该领域工作台：用上面的工具直接操作它，让用户在主区实时看到结果；不要试图用文件工具生成独立文件来绕过主区（那些工具不在面上）。')
    lines.push('- 锁终生固化、不可解锁；确需其他领域的能力（网采素材、查资料、读写邮件等），或确实需要 shell/构建这类通用能力（例如改插件源码、跑测试），不要新开会话——用 subagent 派一个子代理去做，派发 prompt 的第一行写「【领域】<name>」声明它的能力（只读/检索写 none），做完把结果回传给你。子代理是独立会话，不受本锁的收窄约束。锁状态可用 mode_status 查询。')
    return lines.join('\n')
  }

  /**
   * 感知闸：把锁状态作为动态系统提示 section 挂到 DSH systemPrompt 服务（幂等）。
   * text 回调每次 assemble 求值（DSH 每步组装提示时调用），按 context.agent.session.id
   * 读锁：锁定 → 注入感知文本；未锁定/无会话 → 返回 ''（空 section 自动消失，零开销）。
   * 锁可在会话中途被认领（墙上点选），回调动态读取故无需监听 agent 生命周期。
   * 引用计数与 install(tools) 同语义：driver apply 与各套件 registerWithDsh 共享一份注册。
   * 底座缺席（无 systemPrompt / 不支持 section）→ 降级为仅 when/guard 生效。
   * @returns {() => void} 引用计数 disposer
   */
  function installPrompt(systemPrompt) {
    if (!systemPrompt || typeof systemPrompt.section !== 'function') return () => {}
    if (!promptInstalled) {
      try {
        const dispose = systemPrompt.section({
          name: 'capyclaw:session-mode-lock',
          order: 900,
          interpolate: false,
          text: (context) => {
            const kind = modeOf(sessionIdOf(context))
            /* 锁定 → 感知闸（主区交付纪律）；未锁定 → 能力路由表（让模型第一时间
             * 发现可用领域该用哪个工具，而不是凭工具描述猜或退回 shell）。 */
            return kind ? awarenessText(kind) : routingText()
          },
        })
        if (typeof dispose === 'function') promptDisposers.push(dispose)
        promptInstalled = true
      } catch { /* 底座不支持 section 时降级：仅 when/guard 生效 */ }
    }
    promptRefs++
    let released = false
    return () => {
      if (released) return
      released = true
      promptRefs--
      if (promptRefs > 0) return
      for (const dispose of promptDisposers.splice(0)) {
        try { dispose() } catch { /* 忽略重复释放 */ }
      }
      promptInstalled = false
    }
  }

  /**
   * 能力发现面过滤：锁定会话里剔除异领域描述符（conductor_discover 自动受约束）。
   * 无 domain 的描述符（编排/核心基建）保留。未锁定 → 原样返回。
   */
  function filterEntries(entries, sessionId) {
    const lock = modeOf(typeof sessionId === 'string' ? sessionId : sessionIdOf(sessionId))
    if (!lock) return entries
    return (entries || []).filter((entry) => {
      const d = entry?.descriptor || {}
      const domain = domainByTool.get(String(d.tool || d.name)) || domainBySuite.get(String(entry?.suite)) || ''
      return !domain || domain === lock
    })
  }

  return {
    declareTools, domainOf, modeOf, sessionIdOf, isVisible, whenFor, guard, install, installPrompt, filterEntries,
    knownKinds, isKnownKind, declareRouting, hasRouting, routingList, routingText,
    /* 工具面收窄（2026-12-01）：名单与逐 agent 应用，导出供契约测试直接断言。 */
    substrateTools: () => SUBSTRATE_TOOLS,
    allowListFor,
    syncAgentSurface,
    releaseAgentSurface,
    agentSurfaces: () => [...surfaceByAgent.entries()].map(([key, entry]) => ({ key, kind: entry.kind, signature: entry.signature })),
    /* 工具目录 / 注意力闸（2026-11-28）：register() 用 projectDefinition 取投影与 defer 标记，
     * execute 前 noteExecution 喂证据，setDeferSupport 由 driver 按模型目录判定。 */
    setDeferSupport,
    catalogActive,
    projectDefinition,
    noteExecution,
    searchTools,
    catalogStats: () => (catalog ? catalog.stats() : { total: 0, resident: 0, deferred: 0, usageSamples: 0 }),
    catalogSeed: (stats) => {
      if (!catalog || !stats || typeof stats !== 'object') return false
      for (const [name, value] of Object.entries(stats)) catalog.observe(name, value || {})
      return true
    },
    catalogForget: (name) => { if (catalog) catalog.forget(name) },
    attentionCount: (name) => attentionUsage.get(String(name || '')) || 0,
  }
}
