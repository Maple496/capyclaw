/**
 * 子代理委派通道（delegation channel）——策略层，纯函数、零 cordis 依赖，便于单测。
 *
 * 背景（2026-11-27 用户提出）：会话锁定一种工作模式后（capyclaw mode-gate），仍需要
 * 网采素材、查资料、读写邮件。DSH 自带的 subagent 就是通道本体：子代理是独立会话
 * （自己的 session id），**不继承**父会话的模式锁，所以它的跨领域工具是可见可用的。
 * 缺的从来不是传输，而是三样「通道语义」：
 *
 *   1) 出口政策（awarenessText）：锁定会话要知道「可以派子代理去别的领域取东西」。
 *      改之前感知文本只说「其他领域不适用本会话，请提示用户新开会话」——模型读到的
 *      是拒绝，不是出口。
 *   2) 子代理契约（childText）：子代理要知道自己是子代理、父会话锁在哪个领域、
 *      该回传什么（素材/结论/文件绝对路径）、不该碰什么。
 *   3) 一条硬闸（guard）：子代理调用「父会话锁定领域」的工具 → 拒绝。理由不是权限，
 *      而是结构性事实：锁领域 = 父会话的主区工作台，内容随会话绑定（PPT 侧
 *      layers/l3-suites/ppt/src/server/store/sessions.mjs 的 backendFor 按 sessionId 取 deck），
 *      子代理写了父会话也看不到，白干还可能误导。
 *
 * 这条硬闸刻意**零配置**：不新增 routing card 字段、不维护第二份领域白名单。
 * 「父会话锁定的领域」本身就是唯一判据（锁的语义已经是「本会话主区工作台」），
 * 工具→领域仍走 toolHost.modeGate.domainOf（路由卡单一真源）。
 *
 * 字节产物两个方向都只走文件中心（不另造通道）：
 *   出站 父→子：父会话 file_put 入库（scope=work 即父子共享的「公共文件夹」）→ 把 @file/<id>
 *     写进子代理 prompt 作为交付对象（如「用 mail_compose 的 attachments 把 @file/<id> 发出去」）；
 *   回传 子→父：子代理 file_put 入库 → 只回传 @file/<id>，父会话用 file_path 换路径或直接给下游。
 *   传本机临时路径等于开第二个入口（子代理看不到父会话的临时目录），提示里明令禁止。
 *
 * 依赖注入（测试与复用都靠它；任一依赖缺席 → 对应闸自动降级为空操作）：
 *   getSessionMode(sid) -> { kind } | null    // work-store.getSessionMode
 *   getDomain(toolName) -> string             // toolHost.modeGate.domainOf
 */

/** 提示段名字：与 mode-gate 的 `capyclaw:session-mode-lock` 分开，additive 不抢段。 */
export const PROMPT_SECTION = 'capyclaw:delegation-channel'
/** 排在 mode-gate 感知段（order 900）之后：先讲「你在哪个工作台」，再讲「怎么借别的手」。 */
export const PROMPT_ORDER = 910

/** 硬闸拒绝码（与 mode-gate 的 SESSION_MODE_LOCKED 区分开：这是委派规则，不是本会话被锁）。 */
export const CHANNEL_BLOCKED = 'DELEGATION_CHANNEL_BLOCKED'

/**
 * 子会话能力分配契约（唯一机制，2026-11-27 用户定调）。
 *
 * 为什么要有它：子会话的领域原先有两个来源——套件在首次写入时**隐式认领**（谁先写谁占），
 * 以及子会话自己调 mode_lock。隐式认领是单向不可逆的（claimSessionMode 无 unlock），
 * 选错领域的代价不是重试一次，而是整个子会话报废、必须重派；而「自己选」这一路还带
 * 一个更隐蔽的故障形态：实测 T4 子代理 web_fetch 失败后**自行漂移到 browser 领域**去
 * 兜底，那次只是碰巧没网才没让它认领掉。
 *
 * 所以分配点收敛成一个、且只有一个：**父会话在派发 prompt 的第一行写「【领域】<name>」**。
 * 单值、不写候选、不点名工具（工具名随版本变，写进提示等于把实现冻结在提示里）。
 * 子会话拿到这一行就是它的全部能力；领域内怎么干（选工具、几步、换来源）它自己定。
 *
 * 配套硬闸共三条，合起来把契约从「提示词里的请求」变成「派发那一刻的判定」：
 *   1. 已锁定的会话派发 subagent / subagent_fork 时，prompt 第一行必须是领域声明；
 *   2. 子代理不得调用 mode_lock（能力只在派发时分配，自锁/改派一律拒绝）；
 *   3. 子代理调用父会话锁定领域的工具 → 执行期拒绝（数据归属，见 childText）。
 *
 * 第 1 条之所以能上闸：DSH 的 toolGuard 在 dispatch 之前执行，拿到的 execution 上带着
 * 已快照的 `arguments`（`@deepseek-ai/dsh-tools` 的 `src/pipeline.ts`：`createExecution`
 * 里 `{ ...base, arguments: deepFreeze(snapshotJsonValue(exec.arguments)) }`，
 * `prepare()` 里 `checkGuards(exec)` 早于派发）——所以派发文本在那一刻是可读的。
 *
 * 只校验「有没有写」，不校验「写得对不对」：领域名单由各套件在隔离环境里注册，
 * 根 toolHost 的 knownKinds() 看不到全部（实测只有规范白名单 6 个），拿它做准入会误杀。
 * 写错的值由子代理侧 fail-closed 兜住（见 childText）。
 */
export const DOMAIN_PREFIX = '【领域】'

/** 显式声明「这次派发不需要领域能力」（只读文件、检索、计算）。单值，与领域名同一位置。 */
export const DOMAIN_NONE = 'none'

/** 会创建子会话的工具：这类调用的 prompt 就是能力分配的唯一载体。 */
export const DISPATCH_TOOLS = Object.freeze(['subagent', 'subagent_fork'])

/** 生成领域声明行（父会话派发时写在 prompt 第一行）。空领域 → ''，不产出半个声明。 */
export function domainLine(domain) {
  const name = String(domain || '').trim()
  return name ? `${DOMAIN_PREFIX}${name}` : ''
}

/**
 * 从派发 prompt 里读领域声明：只认**第一个非空行**，单值，`[a-z0-9_-]` 之外一律视为无效。
 * 缺失 / 多值 / 写成候选 → ''（= 没分配，子会话按 fail-closed 处理）。
 */
export function declaredDomainOf(prompt) {
  for (const raw of String(prompt == null ? '' : prompt).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (!line.startsWith(DOMAIN_PREFIX)) return ''
    const value = line.slice(DOMAIN_PREFIX.length).trim().toLowerCase()
    return /^[a-z0-9][a-z0-9_-]*$/.test(value) ? value : ''
  }
  return ''
}

/** 会话的父会话 id：只有子代理（及派生会话）的 header 才有 parentSession。 */
export function parentSessionIdOf(session) {
  const pid = session?.header?.parentSession
  return pid ? String(pid) : ''
}

/**
 * 从上下文里取会话对象。**不能只认 context.agent.session 一种形状**：
 * 2026-11-27 实测（tool-host 日志取证）模型切换后 `context.agent.session` 会缺席，
 * 只认这一种形状的话，本包的两道闸会一起静默失效——guard 变成放行（子代理能直接
 * 写父会话的工作台）、提示段变成空串（子代理契约消失）。两者都不报错，查起来极慢。
 * 与 tool-host 的 sessionIdOf 同构：任一路径命中即可，接受对象或字符串。
 */
export function sessionOf(context) {
  const candidates = [context?.agent?.session, context?.session, context?.agent?.sessionId, context?.sessionId]
  for (const candidate of candidates) {
    if (!candidate) continue
    if (typeof candidate === 'string') return { id: candidate }
    if (typeof candidate === 'object' && candidate.id) return candidate
  }
  return null
}

/**
 * 建一个通道实例。
 * @param {{ getSessionMode?: (sid: string) => object|null, getDomain?: (tool: string) => string }} deps
 */
export function createChannel({ getSessionMode, getDomain, getKinds } = {}) {
  /* 锁终生固化（work-store.claimSessionMode 无 unlock），故只缓存「已落定」的 kind；
   * 空值不缓存，会话中途被认领也能立刻读到。 */
  const lockCache = new Map()

  function lockOf(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return ''
    if (lockCache.has(sid)) return lockCache.get(sid)
    let kind = ''
    try {
      const rec = getSessionMode ? getSessionMode(sid) : null
      kind = rec && rec.kind ? String(rec.kind) : ''
    } catch { kind = '' }
    if (kind) lockCache.set(sid, kind)
    return kind
  }

  /** 该会话是子代理、且父会话已锁定 → 父锁定的 kind；否则 ''。 */
  function parentLockOf(session) {
    const pid = parentSessionIdOf(session)
    return pid ? lockOf(pid) : ''
  }

  /** 是否「父会话已锁定」的子代理会话（提示与硬闸的判据）。 */
  function isDelegated(session) {
    return !lockOf(session?.id) && parentLockOf(session) !== ''
  }

  /**
   * 可用领域名：一律问 toolHost.modeGate.knownKinds（路由卡的单一真源）。
   * 本插件不维护第二份领域白名单——那正是要消灭的多重实现。
   */
  function kindsOf() {
    try {
      const kinds = getKinds ? getKinds() : null
      return Array.isArray(kinds) ? kinds.map((k) => String(k || '').trim()).filter(Boolean) : []
    } catch { return [] }
  }

  /**
   * 派发前的领域声明校验（硬闸 1）。只有一种失败形态：**没声明**。
   * 值写错（不存在的领域、拼错）不在这里拦——理由见函数内注释：准入名单不可靠，
   * 而子代理侧对「没拿到的领域」是 fail-closed 的，写错会当场停下回报。
   * @returns {{reason: string, info: object}|undefined} 拒绝原因；通过则 undefined
   */
  function checkDispatch(execution, parentKind) {
    /* 交接单正文的字段名是 `prompt`（DSH 的 subagent 契约）。兼容 `task`：模型偶尔会自己
     * 发明参数名（2026-12-01 实测：11 次连败里 8 次用 `task`），此时即便写了【领域】也读不到，
     * 落到下面的「没声明」分支——报错方向完全指错，模型只会改正文、不会改参数名。
     *
     * **`description` 不算正文**：DSH 里它是 3-5 个词的短标签，拿它当正文只会把
     * 「参数缺失」误报成「没写领域」。所以只从 prompt/task 里取第一个非空串。 */
    const args = execution?.arguments || {}
    const pickBody = (a) => {
      for (const key of ['prompt', 'task']) {
        const value = a?.[key]
        if (typeof value === 'string' && value.trim()) return value
      }
      return ''
    }
    const prompt = pickBody(args)
    if (!prompt) {
      return {
        reason: '派发被拒：没有拿到交接单正文。subagent/subagent_fork 的参数是 '
          + 'description（3-5 个词的短标签）+ prompt（正文，必填）；这次传的是 '
          + (Object.keys(args).join(' / ') || '（空）')
          + '。请在 prompt 的**第一行**写「' + DOMAIN_PREFIX + '<name>」，之后按交接单写正文。',
        info: {
          name: 'DelegationPromptMissing',
          code: CHANNEL_BLOCKED,
          rule: 'missing-prompt',
          tool: String(execution?.name || ''),
          keys: Object.keys(args),
          parentKind: parentKind || null,
        },
      }
    }
    /* 硬闸 0（对所有会话生效，与锁无关）：把本机临时路径当交接件传出去。
     * 子代理看到的是它自己的临时目录，父会话的临时文件它拿不到；而每条临时路径都是
     * 「文件进入系统」的第二个入口（文件中心才是唯一入口）。
     *
     * 只拦**系统临时目录**（%TEMP% 一类、/tmp/、macOS 的 /var/folders/），不拦仓库内路径：
     * 子代理默认继承父会话的工作目录，仓库里的东西它自己读得到，把仓库内路径拦下来是误拦
     * （2026-11-27 实测：`.tmp-probe2.mjs` 这类仓库根临时脚本曾被一并拒掉，而子代理本来
     * 就能读它）。同理也不拦仓库内绝对路径——那是正常的只读定位信息，89 次派发里大量
     * prompt 带仓库路径。真正会丢字节的只有「父会话私有、子代理看不到」的临时目录。 */
    const tempHit = prompt.match(/(?:[A-Za-z]:[\\/][^\s"']*[\\/](?:Temp|tmp)[\\/]|\/(?:tmp|var\/folders)\/)/)
    if (tempHit && !/@file\//.test(prompt)) {
      return {
        reason: '派发被拒：prompt 里传了本机临时路径（' + tempHit[0] + '），而字节只走文件中心。'
          + '请先用 file_put 把该产物入库（默认 scope=work，同一 work 下父子共享），再把 @file/<id> 写进 prompt；'
          + '子代理看不到你的临时目录，临时路径也不是分发入口。',
        info: {
          name: 'DelegationHandoffNotInFileCenter',
          code: CHANNEL_BLOCKED,
          rule: 'temp-path-handoff',
          tool: String(execution?.name || ''),
          path: tempHit[0],
        },
      }
    }
    const declared = declaredDomainOf(prompt)
    if (declared) return undefined
    /* parentKind 为空 = 本次派发不要求领域声明（未锁定会话 / 子代理）。 */
    if (!parentKind) return undefined
    /* 只拦「没写」，不拦「写错」：knownKinds() 是**本进程这一份** toolHost 的视角，各套件
     * 在隔离环境里注册工具，它们的领域名不一定回流到这里——实测根 toolHost 只报出规范
     * 白名单那 6 个，而 mail / linux 都是合法派发目标。拿它当准入会把正常派发误杀，
     * 代价远大于放掉一个拼写错误（后者由子代理侧 fail-closed 兜住）。 */
    return {
      reason: `派发被拒：本会话锁定在「${parentKind}」工作模式，派子代理时必须分配能力。`
        + `请在 subagent 的 prompt **第一行**写「${DOMAIN_PREFIX}<name>」（只写一个领域名，不写候选、不点名工具），`
        + `这次只需要只读/检索/计算、不需要任何领域能力时写「${DOMAIN_PREFIX}${DOMAIN_NONE}」。`
        + `第一行之后照交接单写：产出 / 来源 / 形态 / 回传 / 禁止事项。`,
      info: {
        name: 'DelegationAllocationRequired',
        code: CHANNEL_BLOCKED,
        rule: 'undeclared-domain',
        tool: String(execution?.name || ''),
        parentKind,
      },
    }
  }

  /**
   * 全局 toolGuard：子代理不得调用父会话锁定领域的工具。
   * 其他情形一律放行——本会话自己已锁的判定归 mode-gate，不在这里重复。
   * @returns {{reason: string, info: object}|undefined}
   */
  function guard(execution) {
    const name = String(execution?.name || '')
    /* 硬闸 1/2：派发那一刻校验能力分配。只有「已锁定、且自己不是子代理」的会话才需要声明
     * ——未锁定的会话没有领域词汇表，逼它写声明只是添乱；子代理派发本来就会被内核的
     * depth 上限拦下，不在这里抢答。 */
    if (DISPATCH_TOOLS.includes(name)) {
      const self = sessionOf(execution)
      const kind = lockOf(self?.id)
      /* 两道检查共用一次调用，但语义不同：
       *   · 临时路径交接闸（parentKind 无关）——所有会话都查，拦的是「字节怎么过手」；
       *   · 【领域】声明闸（parentKind 非空才查）——只有「已锁定、且自己不是子代理」的
       *     会话需要声明：未锁定会话没有领域词汇表，子代理再派还会被内核 depth 上限处理。 */
      const requirement = kind && !parentSessionIdOf(self) ? kind : ''
      return checkDispatch(execution, requirement)
    }
    /* 能力分配的唯一入口是派发（父会话在 prompt 第一行写【领域】），所以子代理不得自己
     * 锁定/改派：mode_lock 在子代理会话里一律硬拒。 */
    if (name === 'mode_lock') {
      const self = sessionOf(execution)
      if (parentSessionIdOf(self)) {
        return {
          reason: '子代理不得自己锁定工作模式（mode_lock）：能力只在派发时分配——父会话在派发 prompt 的第一行用'
            + `「${DOMAIN_PREFIX}<name>」声明，领域内怎么干由你自己定，但领域本身不能自选或改派。`
            + '确需别的领域，请停下把手上的结果按 {"ok":false,"reason":"原始报错","need":"需要父会话另派 <领域> 子代理"} 回传。',
          info: { name: 'DelegationAllocationBlocked', code: CHANNEL_BLOCKED, rule: 'self-allocate', tool: name },
        }
      }
      return undefined
    }
    let domain = ''
    try { domain = name && getDomain ? String(getDomain(name) || '') : '' } catch { domain = '' }
    if (!domain) return undefined
    const session = sessionOf(execution)
    if (lockOf(session?.id)) return undefined
    const parentLock = parentLockOf(session)
    if (!parentLock || domain !== parentLock) return undefined
    return {
      reason: `本会话是子代理，父会话锁定在「${parentLock}」工作模式：`
        + `「${name}」属于「${domain}」领域，而 ${parentLock} 工作台的内容随父会话绑定，子代理不得代写（写了父会话也看不到）。`
        + `请把素材/结论/文件绝对路径回传父会话，由父会话用 ${parentLock}_* 工具完成主区交付。`,
      info: {
        name: 'DelegationChannelBlocked',
        code: CHANNEL_BLOCKED,
        reason: `child of ${parentLock}-locked session called ${domain} tool ${name}`,
        domain,
        parentLock,
      },
    }
  }

  /**
   * 动态系统提示段的文本（DSH 每步组装提示时求值）。
   * 顺序有讲究：**先判「是不是子代理」再判「自己有没有锁」**。
   * 2026-11-27 日志取证：子会话 62fe7a5b 在 seq=8 拿到子代理契约，用了 browser 工具被
   * browser 套件认领后，seq=31 起 lockOf(自己) 变成 'browser'，于是下发的是**父侧出口
   * 政策**——「本会话锁定在 browser…用 subagent 派一个子代理去做」。而子代理再派会被内核
   * 硬拒（subagent depth 2 exceeds maxDepth 1），等于让它去做一件结构上不可能的事，同时
   * 把红线（不代写父工作台/不做需确认动作）从提示里顶掉了。故：子代理恒拿子代理契约。
   */
  function promptText(context) {
    const session = sessionOf(context)
    const parentLock = parentLockOf(session)
    if (parentLock) return childText(parentLock)
    /* 子代理（父会话未锁定）：仍要给子代理契约——不能自锁、不能代写父工作台、字节走
     * @file、失败按格式回传，这几条与父会话是否锁定无关。 */
    if (parentSessionIdOf(session)) return childText('')
    const kind = lockOf(session?.id)
    if (kind) return awarenessText(kind, kindsOf())
    /* 未锁定会话：这里原本返回空串，直接后果是 888 个会话里只有 2 个拿到过委派契约
     * （取证：89 次派发只有 1 次写了【领域】、1 次提到 @file）——因为绝大多数派发发生在
     * 未锁定会话里，而契约当时只发给锁定会话。能力分配那半（【领域】声明）确实只对锁定
     * 会话有意义，但交接单/@file/两段式/失败判定与锁无关，必须对所有会话生效。 */
    return unlockedText()
  }

  return { guard, promptText, lockOf, parentLockOf, isDelegated }
}

/**
 * 锁定会话的出口政策。三条红线都是结构性的（不是偏好）：
 *   · 不代写工作台：内容随会话绑定，子代理写了父会话看不到（硬闸兜底）。
 *   · 不做需确认的不可逆动作：子代理的 approvalPolicy 恒为 never（DSH
 *     child-agent.ts captureDelegatedPolicyOverrides），无法向用户确认。
 *   · 一个子代理只做一件事：多数套件在首次写入时认领会话领域（如 browser
 *     「非 read 工具执行前认领」），子代理会被自己的领域锁住，跨领域调用会被拒。
 */
export function awarenessText(kind, kinds = []) {
  const roster = Array.isArray(kinds) && kinds.length
    ? `本进程可见的领域：${kinds.join(' / ')}（各套件在隔离环境里可能另有领域名——拿不准就用 mode_status 或该套件路由卡上写的名字，不要自己编）`
    : '领域名一律以 mode_status / mode_lock 报的合法列表为准，不要自己编'
  /* 开篇第一句就写清「面上有什么」，而不是把这条藏在第二条长 bullet 里：2026-12-01 实测
   * （session-3d3e7b5b）父会话拿到了整段政策，仍在 step 10 直接调 mail_compose，撞一次锁才
   * 转派子代理——白花一步。放在首句是让「不可用」在模型读到第 100 个字时就已经知道。 */
  return `【委派通道（子代理）】本会话锁定在「${kind}」工作模式，工具面上只有「${kind}_* + 地基」这一族；邮件、浏览器、画布、控屏等其它领域一律不在面上（即使你记得名字、之前也调通过，现在调用只会换来一条拒绝）。需要它们时不必新开会话、也不要退回 shell——用 subagent 派一个子代理去做。子代理是独立会话，不受本锁约束，做完把结果回传给你。\n`
    + `- 工具面（先看清楚）：你的工具面已被收窄成「${kind} 这一族 + 跨领域地基」。地基是 read / grep / glob、file_*（文件中心）、todo_write、compress、skill、present、subagent、send_message、web_search / web_fetch，以及框架核心的 mode_lock / mode_status。**write / edit / pwsh 不在地基里**——它们是能写文件、跑脚本、起浏览器的万能钥匙，留着等于没封；所以本会话不能跑构建/测试/改源码，这类活同样派子代理。锁在本会话第一次**改写**时落定（读不算承诺），之后就固定不变。\n`
    + `- 能力分配（唯一入口）：派发 prompt 的**第一行**写「${DOMAIN_PREFIX}<name>」，只写一个领域，不写候选、不点名具体工具（工具名随版本变，写进 prompt 等于把实现冻结）；只读/检索/计算、不需要任何领域能力时写「${DOMAIN_PREFIX}${DOMAIN_NONE}」。${roster}。**这一行是强制的**：已锁定的会话缺这一行会被硬拒（派发根本没发生），因为子代理的领域一旦被套件隐式认领就不可逆。\n`
    + `- 交接单（写进 prompt 的六段，缺哪段就在子代理那边变成猜）：⓪先写第一行领域声明（领域名，或 ${DOMAIN_NONE}）①要什么产出（一句话）②来源（网址 / 检索词 / @file/<id>）③交付物形态（@file/<id> 还是纯文本）④回传格式（只回传 X，不要复述上下文）⑤禁止事项（不碰主区工作台、不自行发送）。\n`
    + `- 命名先查重：同一父会话下子代理名字必须唯一，撞名会直接返回 isError「agent name "x" is already used by another subagent you created」。派发前先 list_agents 看已占用的名字，或直接用带序号/日期的唯一名（mail-sender-2、ppt-fetch-1127）；撞名就换名重试，不要因此放弃派发，也不要重复派发同一件事。\n`
    + `- 出站交接（父 → 子）：要交给别的领域使用的**字节产物**（deck、文档、图片、表格、附件），先 file_put 入库（默认 scope=work，同一 work 下父子共享——这就是「公共文件夹」），拿到 @file/<id>；派发时把 @file/<id> 写进 prompt 作为交付对象，例：ppt 导出 deck → file_put → 派子代理「用 mail_compose 的 attachments 把 @file/<id> 发出去」。不要传本机临时路径：子代理看不到你的临时目录，而每条临时路径都是「文件进入系统」的第二个入口。\n`
    + `- 回传文件（子 → 父）：图片、截图、表格、deck 等**字节产物**让子代理用 file_put 入库（默认 scope=work，同一 work 下所有会话都能取），只回传 @file/<id>；纯文本结论才直接写在回复里。你拿到 @file/<id> 后可用 file_path 换成本机绝对路径，或直接作为附件交给下游（mail_compose 的 attachments 接受 @file/<id>）。\n`
    + `- 失败与兜底（子代理没做成怎么办）：子代理的失败会以完成通知原样回到你这里——内容是它自己写的 ok:false / 报错原文，不是框架另行包装的异常，所以**必须由你判定**。①判定：回传里出现 ok:false、原始报错、与你派发的目标不符、或干脆空回传，一律按失败处理，不得当成完成。②重试：先换一条路（换名重派 / 把任务缩到可验证的一步 / 换来源或换子代理），同一个失败连试两次为限，不要第三次照原样重派。③兜底上报：仍失败就向用户报三件事——原始报错原文、你已经试过什么、需要用户决定什么；禁止把未完成说成完成，禁止替子代理补写它没给的内容。\n`
    + `- 红线一：子代理不得代写本工作台。${kind} 领域的内容随本会话绑定，子代理调用会被硬拒；要让用户在主区看到结果，必须由本会话用 ${kind}_* 工具自己完成。\n`
    + `- 红线二：子代理不得做「未经用户确认」的发送、删除、下单、支付等不可逆动作——它的 approvalPolicy 恒为 never，无法向你背后的用户确认。正确顺序是两段式：先派采集/草拟子代理把材料或草稿做好（邮件做到「草稿」为止，回传草稿 id 或文件路径），你在对话里把「收件人/主题/正文」或「要删哪几封」交给用户确认；用户确认后再派一个只做这一件事的执行子代理，prompt 里写明「用户已确认，只发送这一份草稿」，不要顺手做别的。执行子代理的 prompt 必须带上**真实对象的 id**（草稿 id / 邮件 id / @file/<id>）和据此可核对的字段，并把它的活限定成三步：读该对象核对字段 → 执行这一件事 → 核对结果（如 Sent 里有、Drafts 里没了）；不要让执行子代理自己翻找目标，也不要让它重新拟稿——审批对象是用户确认过的那一份，换一份就失去了确认的意义。\n`
    + `- 一点一次：一个子代理只做一件事、只在一个领域。子代理首次写某个领域时会被该套件认领锁定（终生固化），之后再换领域必然被拒；跨领域的活请分多次派发，每次第一行写不同的领域声明。`
}

/**
 * 未锁定会话的委派契约（短版）：只写「与锁无关、但有实证代价」的那几条。
 * 刻意不写【领域】声明——未锁定会话没有领域词汇表，强制声明只会制造无意义的第一行。
 */
export function unlockedText() {
  return '【委派纪律】派子代理（subagent/subagent_fork）时按下面做，这些条目的代价都用会话日志量化过：\n'
    + `- 交接单（写进 prompt，缺哪段子代理就在那边猜）：①要什么产出（一句话）②来源（网址 / 检索词 / @file/<id>）③交付物形态（@file/<id> 还是纯文本）④回传格式（只回传 X）⑤禁止事项（不碰父会话工作台、不自行发送）。实测派发 prompt 中位数 1838 字却只有 1/89 提到 @file——少写的不是篇幅，是「产出给谁、以什么形态回」。\n`
    + '- 字节只走文件中心：要交接的**字节产物**（deck/文档/图片/表格/附件/截图）先 file_put 入库拿 @file/<id>，把 @file/<id> 写进 prompt；不要让子代理去读你的临时目录（它看不到），也不要传本机临时路径——每个临时路径都是「文件进入系统」的第二个入口。\n'
    + '- 并行与等待：彼此独立的派发要在**同一条消息里**一起发，然后继续干别的；只剩等结果时才结束本轮，不要 sleep 或轮询。子代理失败会以完成通知回来，必须由你判定 ok:false / 报错原文 / 空回传并决定重试或上报，禁止把未完成说成完成。\n'
    + '- 名字先查重：同一父会话下子代理名唯一，撞名会直接报 isError；派发前 list_agents 或直接用带序号的唯一名。\n'
    + '- 不可逆动作两段式：子代理的 approvalPolicy 恒为 never（内核硬编码），无法向用户确认，所以发送/删除/下单/支付一律「先派子代理做草稿 → 你在对话里请用户确认 → 再派只做这一件事的执行子代理」。执行子代理的 prompt 要带真实对象 id（草稿 id / 邮件 id / @file/<id>）和据此可核对的字段，并把它限定成三步：读该对象核对 → 执行这一件事 → 核对结果；不要让子代理自己翻找目标，也不要让它重新拟稿。\n'
    + '- 大扇出用 workflow：同一个任务要铺到很多文件/很多来源、且各分支互不依赖时，用 workflow 写脚本编排（内部分阶段 fan-out），不要手搓十几次 subagent——本机历史里 workflow 可用但 0 次使用，扇出全靠一个个派发，这是效率缺口。'
}

/**
 * 子代理会话的契约。
 * @param {string} parentLock 父会话锁定的领域；空串 = 父会话未锁定（子代理仍需要这份契约：
 *   它照样不能自锁、不能代写父工作台、字节要走 @file、失败要按格式回传——这些都跟锁无关）。
 */
export function childText(parentLock) {
  const head = parentLock
    ? `【子代理通道】你是父会话派出的子代理，父会话锁定在「${parentLock}」工作模式。\n`
      + `- 父会话的主区工作台归它自己：不要调用「${parentLock}」领域的工具（会被硬拒），也不要试图重建/覆盖父会话已定的内容。\n`
    : '【子代理通道】你是父会话派出的子代理（父会话未锁定领域，你也没有被分配领域）。\n'
      + '- 父会话的主区工作台归它自己：不要用 canvas_* / ppt_* 这类工具去写父会话正在编辑的画布或幻灯片（写了父会话看不到），把内容回传给父会话由它交付。\n'
  return head
    + `- 你的领域由父会话分配：派发 prompt 第一行的「${DOMAIN_PREFIX}<name>」。领域内怎么干（用哪个工具、几步、要不要换来源）你自己定，但不要跨出这个领域。第一行是「${DOMAIN_PREFIX}${DOMAIN_NONE}」时，这次派发不含领域能力，你只做只读/检索/计算。\n`
    + `- 没有那一行 = 没分配：只做文件/检索/计算类工作（read / write / glob / grep / pwsh / file_*），碰到领域工具就停下按失败格式回报，不要自己挑一个领域顶上——自选领域会被套件认领锁定且不可逆，代价是整轮白跑。注意：一旦你按某个领域干了活、被该套件认领锁定，你的工具面会随之收窄成「那个领域 + 地基」，write / edit / pwsh 会从面上消失（它们不在跨领域地基里）；要写完再算，就先把需要通用的那步做完再进领域。\n`
    + `- 不要调用 mode_lock：子代理自锁会被硬拒。能力只在派发时分配；确实需要别的领域，把结果回传父会话，由它分次另派。\n`
    + `- 做完只回传素材/结论/文件绝对路径（含必要来源链接），不要复述父会话已有的内容。\n`
    + `- 接手的产物以 @file/<id> 形式出现：用 file_path 换本机路径，或原样交给下游工具（如 mail_compose 的 attachments）；不要要求父会话重发本机路径，也不要自己另找来源重下一份——公共文件夹里那份就是唯一真源。\n`
    + `- 回传文件：图片、截图、表格等字节产物用 file_put 入库（默认 scope=work，父会话同 work 可见），只回传 @file/<id>；不要把大段字节或长表格贴进回复，文本结论才直接写。\n`
    + `- 不做需用户确认的不可逆动作（发送、删除、下单、支付）：你的 approvalPolicy 恒为 never，无法向用户确认，所以做到「草稿/待确认」为止。只有父会话 prompt 里明确写了「用户已确认，只执行这一次」时，才可执行那一件事，不要顺手做别的。\n`
    + `- 失败怎么回传：做不成时不要沉默、也不要换个说法假装完成。按 {"ok":false,"reason":"原始报错原文","tried":["试过什么"],"need":"父会话或用户该做什么"} 回传，并把「已经确认过的部分」与「没确认的部分」分开写清楚。父会话会按 ok:false 判定失败并决定重试或上报，编造成功会让整条链路把错误当结果用。\n`
    + `- 权限事实（不要靠感觉）：你的 approvalPolicy 由内核钉死为 never，沙箱模式继承父会话的显式设置（父会话是 danger-full-access 时你也是，没有额外一层沙箱兜底，来源见 DSH child-agent 的 captureDelegatedPolicyOverrides）。所以「不做不可逆动作」不是礼仪而是唯一防线——发送/删除/下单/支付这类动作真的没人能替你拦住。\n`
    + `- 一点一次：你首次写某个领域时会被该套件认领锁定，之后再调别的领域会被拒；跨领域请让父会话分次派发（每次换第一行的领域声明）。`
}