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
 * 存储真源：work-store.getSessionMode(sid)（终生固化，无 unlock）。
 * 降级：无 workStore / 无 sid / 未锁定 → 恒可见、不拒（与既有“底座缺席不启用”一致）。
 * 无 domain 的工具（conductor/capyclaw/框架核心 mode_*）恒可见，不受锁限制。
 */

/**
 * @param {{ getWorkStore?: () => object|null }} deps
 */
export function createModeGate({ getWorkStore } = {}) {
  const domainByTool = new Map()   // 原生工具名 → domain
  const domainBySuite = new Map()  // 套件名 → domain（描述符发现面按 suite 兜底）
  const lockCache = new Map()      // sid → kind（锁终生固化，一旦落定永不变更，可缓存）
  let guardInstalled = false
  const guardDisposers = []
  let coreToolsRegistered = false
  const coreDisposers = []
  let installRefs = 0              // 安装方引用计数（见 install 注释）
  let promptInstalled = false      // 感知闸：动态提示 section 是否已注册
  const promptDisposers = []
  let promptRefs = 0               // 感知闸安装方引用计数（与 install 同语义）

  function store() {
    try { return typeof getWorkStore === 'function' ? getWorkStore() : null } catch { return null }
  }

  /** 当前会话锁定的工作模式 kind；未锁定/底座缺席/无 sid → null。 */
  function modeOf(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return null
    if (lockCache.has(sid)) return lockCache.get(sid)
    const ws = store()
    if (!ws || typeof ws.getSessionMode !== 'function') return null
    let rec = null
    try { rec = ws.getSessionMode(sid) } catch { return null }
    const kind = rec && rec.kind ? String(rec.kind) : null
    if (kind) lockCache.set(sid, kind) // 只缓存已落定的锁；null 不缓存（可能稍后被认领）
    return kind
  }

  /** 领域工具在指定会话里是否可见。无 domain / 未锁定 / 同领域 → 可见。 */
  function isVisible(domain, sessionId) {
    if (!domain) return true
    const lock = modeOf(sessionId)
    return !lock || domain === lock
  }

  /** 声明一组工具属于某领域（registerWithDsh / bridge host 注册时调用）。 */
  function declareTools(domain, names = [], suite = domain) {
    const d = String(domain || '').trim()
    if (!d) return
    for (const name of names || []) {
      if (name) domainByTool.set(String(name), d)
    }
    if (suite) domainBySuite.set(String(suite), d)
  }

  /** 某工具的领域；未声明 → ''（恒可见）。 */
  function domainOf(name) {
    return domainByTool.get(String(name)) || ''
  }

  /**
   * DSH register 的 when 条件。未声明领域的工具返回 undefined（不挂 when，恒可见，
   * 也避免给内置/核心工具增加每步求值开销）。
   * @returns {((context: object) => boolean)|undefined}
   */
  function whenFor(name) {
    const domain = domainOf(name)
    if (!domain) return undefined
    return (context) => isVisible(domain, context?.agent?.session?.id)
  }

  /**
   * 全局 ToolGuard（分发硬拒兜底）。非领域工具立即放行（不读 store，内置工具零开销）；
   * 领域工具在异领域锁定的会话里返回 denial。
   * @returns {{reason: string, info: object}|undefined}
   */
  function guard(execution) {
    const name = execution?.name
    const domain = domainByTool.get(String(name))
    if (!domain) return undefined
    const lock = modeOf(execution?.agent?.session?.id)
    if (!lock || domain === lock) return undefined
    return {
      reason: `本会话已锁定为「${lock}」工作模式，「${name}」属于「${domain}」领域，已被框架屏蔽。`
        + `请只用「${lock}」领域的工具完成任务；确需其他领域，请新开一个会话。`,
      info: { name: 'SessionModeLocked', code: 'SESSION_MODE_LOCKED', reason: `locked to ${lock}, tool domain ${domain}` },
    }
  }

  /** 框架核心工具 mode_lock / mode_status（无领域，恒可见）——显式锁定入口与状态查询。
   *  存储经 modeGate 的 getWorkStore 解析（不依赖插件 ctx），故可在任何 tools 就绪时机注册。 */
  function coreTools() {
    const textRender = (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
    const OUTPUT_SCHEMA = { type: 'object', additionalProperties: true }
    const modeLock = {
      name: 'mode_lock',
      description: '把当前会话锁定到一种工作模式（领域），如 rsp/browser/ppt/canvas。锁定后本会话只看得见、调得动该领域的工具，'
        + '其余领域能力被框架从工具面屏蔽并在分发层硬拒。锁终生固化、不可解锁；确需其他领域请新开一个会话。',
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
        const sid = exec?.agent?.session?.id
        if (!sid) return { ok: false, error: '无法识别当前会话，不能锁定' }
        const ws = store()
        if (!ws || typeof ws.claimSessionMode !== 'function') return { ok: false, error: 'work-store 底座缺席，无法锁定' }
        const res = ws.claimSessionMode(sid, kind, 'mode-lock', { explicit: true })
        if (res && res.ok === false) {
          return { ok: false, lockedTo: res.lockedTo, error: `本会话已固化为「${res.lockedTo}」模式，不能改为「${kind}」。确需其他领域请新开一个会话。` }
        }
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
        if (!ws || typeof ws.getSessionMode !== 'function') return { locked: false, reason: 'work-store 底座缺席' }
        if (!sid) return { locked: false, reason: '无法识别当前会话' }
        const rec = ws.getSessionMode(sid)
        if (!rec) return { locked: false, kind: null, message: '本会话未锁定工作模式，所有领域工具可见。' }
        return {
          locked: true, kind: rec.kind, claimedBy: rec.claimedBy || '', claimedAt: rec.claimedAt || '', explicit: !!rec.explicit,
          message: `本会话已锁定为「${rec.kind}」工作模式，其余领域工具已被屏蔽。`,
        }
      },
    }
    return [modeLock, modeStatus]
  }

  /** 把 guard + 核心锁定工具挂到 DSH tools 服务（幂等）。每个套件在 tools 就绪时都会调用，
   *  故核心工具注册不依赖 tool-host driver apply 那一刻 tools 是否已就绪（加载顺序鲁棒）。返回 disposer。
   *  引用计数：多个安装方（driver apply / 各套件 registerWithDsh）共享同一份核心注册，
   *  任一安装方卸载只减引用；最后一个释放才真正摘 guard + 核心工具，避免「丢 disposer」泄漏
   *  与「先卸载者拆掉幸存者底座」两种事故。 */
  function install(tools) {
    if (!tools) return () => {}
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
      guardInstalled = false
      coreToolsRegistered = false
    }
  }

  /**
   * 感知闸文本：锁定会话里注入系统提示，让模型知道主区工作台的存在与唯一交付地位。
   * 只约束「工作台内容任务」的交付路径，不禁止为修插件/查资料等元任务读文件。
   */
  function awarenessText(kind) {
    return `【会话工作模式锁】本会话已锁定为「${kind}」工作模式：GUI 主区界面就是「${kind}」工作台，它是本会话工作台内容任务的指定交付界面。\n`
      + `- 用户要求创作/编辑文档、稿件等工作台内容时，必须用 ${kind}_* 专用工具直接读写主区工作台（先加载 ${kind} 相关 skill），让用户在主区实时看到结果。\n`
      + `- 不得改用 write/pwsh/office_* 等通用文件工具生成独立文件来绕过主区交付；其他领域的工具与技能不适用于本会话。\n`
      + `- 锁终生固化、不可解锁；确需其他领域，请提示用户新开会话。锁状态可用 mode_status 查询。`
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
            const kind = modeOf(context?.agent?.session?.id)
            return kind ? awarenessText(kind) : ''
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
    const lock = modeOf(sessionId)
    if (!lock) return entries
    return (entries || []).filter((entry) => {
      const d = entry?.descriptor || {}
      const domain = domainByTool.get(String(d.tool || d.name)) || domainBySuite.get(String(entry?.suite)) || ''
      return !domain || domain === lock
    })
  }

  return { declareTools, domainOf, modeOf, isVisible, whenFor, guard, install, installPrompt, filterEntries }
}
