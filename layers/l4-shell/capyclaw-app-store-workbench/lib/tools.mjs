/**
 * 工具与能力定义：只依赖 tool-host 的定义 API。工具名统一前缀「appstore_」。
 * AI 安装通道：新任务来时先 appstore_catalog / appstore_detail 读 app 简介（intro），
 * 判断「能否靠安装一个新插件解决」，再 appstore_install_preview 看将发生什么 → 用户确认 →
 * appstore_install（capyclaw-url：预检 → 宿主 pluginManager 热应用 / 缺席回退 dsh plugin add → 校验）。没有模拟安装：
 * 没有可安装包的 app 报 NO_PACKAGE。目录来自在线源 + 本地源合并；换后端不需要改工具面。
 */

/**
 * @param {{ toolHost: object, store: object }} deps
 */
export function createStoreCapabilities({ toolHost, store } = {}) {
  if (!toolHost) throw new Error('[app-store] 需要 toolHost（宿主注入的共享工具面）')
  if (!store) throw new Error('[app-store] 需要 store（商店核心）')
  const { defineTool, defineCapability } = toolHost
  const since = '0.1.0'
  const idArg = { type: 'string', maxLength: 80 }
  const errorCodes = '错误码：NOT_FOUND / NO_PACKAGE（目录条目没有可安装包——该 app 尚未发布安装包，不是安装故障）/ NO_BACKEND / ALREADY_INSTALLED（enabled 或 disabled）/ NOT_INSTALLED / OP_IN_PROGRESS（同一 app 的安装或卸载正在进行，等它结束）/ PLUGIN_MANAGER_FAILED（宿主 pluginManager 安装/卸载失败、被拒绝或抛错；看 application / managerError；pluginManager 缺席时自动回退 CLI）/ INCOMPATIBLE_DSH（DSH 版本不满足 engines.dsh，不可重试；remedy 里给出 allow-version 命令，须用户在终端自行决定是否承担风险）/ BUNDLE_REJECTED（DSH 拒绝启用，不可重试）/ INTEGRITY_MISMATCH（包校验值不符，不可重试）/ TARBALL_UNREACHABLE（网络或 404，可重试一次）/ PROFILE_LOCKED / PROFILE_BUSY（profile 正被占用，可稍后重试）/ DOWNLOAD_FAILED / NO_EXEC_PORT / DSH_CLI_MISSING / PNPM_FAILED / DSH_CLI_FAILED / DSH_CLI_TIMEOUT（pnpm 可能仍在后台跑，先刷新看状态再决定重试）/ VERIFY_FAILED（命令跑完但三处校验不齐；已自动回滚或回滚失败见 rollback 字段）/ DEPENDENTS（有已启用 bundle 依赖它）/ STORE_SELF（商店自身）。失败返回里带 retryable（能否重试）、remedy（给用户的下一步）、restored（DSH 是否已自动回滚）、consistency/rollback（半成品检查与回滚结果）、stderrTail（DSH 原话）、diagnosticsLog（.plugin-manager 日志路径）。以返回的 needsRestart / hotEffectConfirmed / restartReason 为准判断是否需重启'
  /* 失败透给 AI 的诊断字段：与 HTTP 面一致，让模型能判断「重试还是交给用户」。 */
  const diagnosticsOf = (error) => {
    const out = {}
    for (const key of ['kind', 'retryable', 'remedy', 'restored', 'diagnosticsLog', 'exitCode', 'verify', 'consistency', 'rollback', 'steps', 'pnpmMayStillRun', 'dependents', 'op', 'phase', 'required', 'running', 'application', 'managerError']) {
      if (error?.[key] !== undefined) out[key] = error[key]
    }
    if (error?.stderr) out.stderrTail = String(error.stderr).trim().slice(-1500)
    return out
  }

  const catalog = defineTool({
    name: 'appstore_catalog',
    kind: 'read',
    since,
    description: '读应用商店目录（在线源 + 本地源合并，同 id 在线优先；每条带 sourceId）：返回每个 app 的简介(intro)/能力/工具/标签与 installState（enabled/disabled/broken/not-installed/unknown，只由 profile 的 dsh.profile.bundles + node_modules/dependencies 推导；商店记录不参与）、views、size（缺字段为 undefined，不要当成 0）、permissions（目录声明的权限，可能没有）。installed:true 即 profile 里已装（enabled/disabled/broken）；not-installed 才是可安装。商店区按下载量→浏览量→名称排序。返回里的 catalog 是目录规范报告：issues 列出不符合 catalog.schema.json 的条目（errors=必填/形状错误，warnings=缺 engines/author/license/permissions 等建议字段）——只报告不拦截，给用户推荐时若条目有 warnings 可顺带说明。新任务来时先用它（可带 query 关键词）判断「能否靠安装一个新 app-suite 解决」，再决定是否 appstore_install。只读，不改任何状态。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: '关键词：匹配名称/简介/标签/工具名' },
        tag: { type: 'string', maxLength: 40 },
        installedOnly: { type: 'boolean', description: '只看已安装' },
      },
      additionalProperties: false,
    },
    handler: async (args) => text({ apps: await store.listApps(args || {}), catalog: await store.catalogReport() }),
  })

  const detail = defineTool({
    name: 'appstore_detail',
    kind: 'read',
    since,
    description: '读单个 app 的完整详情：简介、能力清单、工具清单、版本/作者/许可证/信息源、views/size/publishedAt 等目录数据（缺字段为 undefined）、permissions（目录声明的权限）、catalogIssues（该条目不符合目录规范之处：errors/warnings；没有则不带）、installState（enabled/已启用、disabled/已停用、broken/损坏、not-installed/未安装、unknown；只由 profile 推导，pending-restart 不再产出）、installRecord 安装记录（怎么装的：command/installedAt/profile；只作历史，不代表已安装）。安装前用它确认这个插件确实覆盖当前任务。',
    inputSchema: { type: 'object', properties: { id: idArg }, required: ['id'], additionalProperties: false },
    handler: async (args) => {
      const app = await store.getApp(args.id)
      if (!app) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'NOT_FOUND', error: `目录中没有这个 app：${args.id}` }) }], isError: true }
      const issue = (await store.catalogReport())?.issues?.find((i) => i.id === app.id) || null
      return text({ ...app, ...(issue ? { catalogIssues: issue } : {}) })
    },
  })

  const installPreview = defineTool({
    name: 'appstore_install_preview',
    kind: 'read',
    since,
    description: '安装前先跑它（只读、不发命令、不联网）：返回将发生什么——app、package、version、tarball、bytes/unpacked、写入的 profile、engines、dataDirs、tools/capabilities、permissions（这个 app 会做什么：[{id,title,risk,source,via}]，risk high=子进程/桌面控制/凭据/麦克风、medium=联网/文件、low=挂界面/注册工具/本机 HTTP；source catalog=目录声明、manifest=由套件清单 requires.capabilities 推导）、permissionsDeclared（false=目录与清单都没声明——给用户确认时要如实说「未声明」，不能说「没有权限」）、writes（node_modules/<pkg>、package.json dependencies、dsh.profile.bundles）、hotApply（当前安装后端是否已接入宿主插件管理器、可热应用），以及 installable（false 时 code 为 NO_PACKAGE / ALREADY_INSTALLED / NO_BACKEND）。installable 与当前 profile 一致：profile 里已装（installed:true，含 enabled/disabled/broken）→ installable:false + ALREADY_INSTALLED（或 NO_PACKAGE）；仅 not-installed 且不满足其它条件才 installable:true。把预览内容（尤其 high 风险权限）给用户确认后再调 appstore_install。',
    inputSchema: { type: 'object', properties: { id: idArg }, required: ['id'], additionalProperties: false },
    handler: async (args) => {
      try { return text({ ok: true, ...(await store.installPreview(args.id)) }) }
      catch (error) { return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: error.code || 'PREVIEW_FAILED', error: error.message }) }], isError: true } }
    },
  })

  const uninstallPreview = defineTool({
    name: 'appstore_uninstall_preview',
    kind: 'read',
    since,
    description: '卸载前先跑它（只读、不发命令）：返回 package、profile、dependents（profile 启用列表里依赖它的其它 bundle）、protected/reason（STORE_SELF=商店自身 / DEPENDENTS=有依赖者，二者都会让卸载被拒）、dataDirs（含体积）、wallIds、removes（node_modules/<pkg>、dependencies、bundles）、hotApply（当前卸载后端是否已接入宿主插件管理器、可热卸载）、needsRestartNote（热重载/需重启的中性说明）。把预览内容（尤其是依赖者与将被删的数据目录）给用户确认后再调 appstore_uninstall。',
    inputSchema: { type: 'object', properties: { id: idArg }, required: ['id'], additionalProperties: false },
    handler: async (args) => {
      try { return text({ ok: true, ...(await store.uninstallPreview(args.id)) }) }
      catch (error) { return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: error.code || 'PREVIEW_FAILED', error: error.message }) }], isError: true } }
    },
  })

  const install = defineTool({
    name: 'appstore_install',
    kind: 'write',
    since,
    description: 'AI 安装通道：安装目录中的一个 app-suite。写动作，先经用户确认：先用 appstore_catalog/appstore_detail 读简介确认匹配，再 appstore_install_preview 把「将发生什么」给用户确认，然后才执行。流程（每步结果进返回的 record.steps）：① 预检（目录条目必须有可安装包；HEAD 确认 tarball 可下载；engines.dsh 与运行中的 DSH 版本比对）② 优先调用宿主注入的 pluginManager.installBundle（HMR 热应用；带 enabled:true 与 expected{name,version}；application="applied" 立即热生效，"restart-required" 已写盘但需重启）③ 宿主不支持热重载（未注入 pluginManager）时回退 DSH 自己的命令 `dsh plugin --profile <当前 profile> add <套件包地址>`（由 DSH/pnpm 从 capyclaw.com 下载并装进当前 profile 的 node_modules；需重启）④ 校验（node_modules 里包版本 + dsh.profile.bundles；不齐则 VERIFY_FAILED 并尝试回滚）⑤ 记录 ⑥ 返回 needsRestart / hotEffectConfirmed / restartReason（profile 里已启用 → 读回 installState=enabled；是否需要重启以这三个字段为准，商店不据此改状态）。已装（profile 里 installed:true，含 enabled/disabled）再装直接 ALREADY_INSTALLED；**broken（bundle 在启用列表但包丢失）允许重新安装**：先清掉残留再装，返回 record.reinstalled:true。同一 app 正在安装/卸载中 → OP_IN_PROGRESS。没有模拟安装：没有可安装包的 app 返回 NO_PACKAGE。' + errorCodes + '。不要伪造成功。',
    inputSchema: { type: 'object', properties: { id: idArg }, required: ['id'], additionalProperties: false },
    handler: async (args) => {
      try {
        const { app, record } = await store.install(args.id)
        const needsRestart = record.needsRestart !== false
        const hotEffectConfirmed = record.hotEffectConfirmed === true
        const note = hotEffectConfirmed || !needsRestart
          ? `已执行 ${record.command || `plugin-manager install ${record.tarball}`} 并校验通过（installState=${app.installState}）；已热生效，无需重启。`
          : `已执行 ${record.command || `dsh plugin --profile ${record.profile} add ${record.tarball}`} 写进 profile 并校验通过（installState=${app.installState}）；重启 DSH 后由宿主加载新插件。`
        return text({
          ok: true, app, record, needsRestart, hotEffectConfirmed,
          restartReason: record.restartReason || null,
          note,
          warnings: record.steps?.find((s) => s.step === 'preflight')?.warnings || [],
        })
      } catch (error) {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: error.code || 'INSTALL_FAILED', error: error.message, ...diagnosticsOf(error) }) }], isError: true }
      }
    },
  })

  const uninstall = defineTool({
    name: 'appstore_uninstall',
    kind: 'write',
    since,
    description: '卸载一个已安装的 app-suite（是否已装只看 profile：enabled/disabled/broken 可卸；not-installed → NOT_INSTALLED，即便 state.json 还有安装记录）。写动作，先经用户确认：先 appstore_uninstall_preview 把依赖者与将被删的数据目录给用户确认，再执行。流程：① 预检（商店自身 → STORE_SELF；有其它已启用 bundle 依赖它 → DEPENDENTS；都拒绝卸载）② 按安装来源卸载：优先调用宿主注入的 pluginManager.removeBundle(package)（HMR 热卸载；"applied" 立即生效，"restart-required" 需重启）；宿主不支持热重载（未注入 pluginManager）时回退 `dsh plugin --profile <当前 profile> remove <package>`；本地 `link:` 安装的包保留本地链接卸载（删 dependencies 条目 + 从 dsh.profile.bundles 摘掉 + 删除 junction 本身，不删目标目录，不走 pnpm，需重启）③ 校验包已从 node_modules 与启用列表移除（否则 VERIFY_FAILED）④ 清理商店记录与展示墙孤儿条目（purgeData=true 时同时删除清单声明的应用数据目录，不可恢复；须先经用户确认才传 true，缺省 false 数据原样保留）⑤ 返回 needsRestart / hotEffectConfirmed / restartReason（以回执为准判断是否需要重启）。卸载完成后 profile 事实立刻变化，再读即 not-installed/installed:false（可再装）；目录条目保留，可再装。' + errorCodes + '。',
    inputSchema: {
      type: 'object',
      properties: {
        id: idArg,
        purgeData: { type: 'boolean', description: 'true=同时删除清单声明的应用数据目录（不可恢复）；AI 须先经用户确认才传 true。缺省 false=数据原样保留。' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    handler: async (args) => {
      try { return text({ ok: true, ...(await store.uninstall(args.id, { purgeData: args.purgeData === true })) }) }
      catch (error) { return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: error.code || 'UNINSTALL_FAILED', error: error.message, ...diagnosticsOf(error) }) }], isError: true } }
    },
  })

  const purgeData = defineTool({
    name: 'appstore_purge_data',
    kind: 'write',
    since,
    description: '清除一个 app 运行时产生的数据（手机同款「清除数据」，与卸载并列，不改变安装状态、不碰已安装的程序文件）：只删除清单 lifecycle.dataDirs 声明的目录，未声明的路径绝不动。不可恢复；AI 须先经用户确认才调用。该操作不会写入 profile，因此不会改变 installState/installed。',
    inputSchema: { type: 'object', properties: { id: idArg }, required: ['id'], additionalProperties: false },
    handler: async (args) => {
      try { return text({ ok: true, ...(await store.purgeData(args.id)) }) }
      catch (error) { return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: error.code || 'PURGE_FAILED', error: error.message }) }], isError: true } }
    },
  })

  const order = defineTool({
    name: 'appstore_order',
    kind: 'write',
    since,
    description: '设置已安装 app 在展示区的顺序（拖动排序的同一条数据面）：传完整 id 数组；未列出的已安装 app 追加到末尾。「已安装」只认 profile 真源（enabled/disabled/broken），state.json 里的旧记录不算、非已安装 id 被忽略。scope=wall 时设置主区展示墙顺序（wallOrder，surface id 序列），缺省 installed 为商店已安装区。',
    inputSchema: {
      type: 'object',
      properties: {
        order: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 200 },
        scope: { type: 'string', enum: ['installed', 'wall'], description: 'installed=商店已安装区（缺省）；wall=主区展示墙' },
      },
      required: ['order'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const scope = args.scope === 'wall' ? 'wall' : 'installed'
      const result = scope === 'wall' ? await store.setWallOrder(args.order) : await store.setOrder(args.order)
      return text({ ok: true, scope, ...result })
    },
  })

  const sources = defineTool({
    name: 'appstore_sources',
    kind: 'read',
    since,
    description: '看商店的信息源与安装后端注册表（依赖倒置的接缝）：当前启用哪些 CatalogSource / InstallBackend（capyclaw-url=唯一安装后端：优先宿主 pluginManager 热应用，缺席回退 dsh plugin add/remove；没有模拟后端）、是否支持实时刷新，以及安装状态的事实来源（installStateSource：profile 目录是否可读，不可读时所有 app 为 unknown）。接入新信息源后用它确认生效。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      const snap = await store.snapshot()
      /* http 源附上 meta（url/fetchedAt/stale/error/count）：stale:true 表示在线目录不可达、正在用缓存快照。 */
      return text({ ...snap, online: (snap.sources || []).filter((s) => s.kind === 'http').map((s) => ({ id: s.id, ...(s.meta || {}) })) })
    },
  })

  return [
    defineCapability({
      id: 'appstore.catalog',
      title: '商店目录与详情',
      domain: 'app-store',
      description: '读社区 app-suite 目录与简介：新任务判断能否靠安装新插件解决的依据。',
      features: ['catalog', 'detail', 'sources'],
      tools: [catalog, detail, sources],
    }),
    defineCapability({
      id: 'appstore.manage',
      title: '安装与展示管理',
      domain: 'app-store',
      description: 'AI 安装通道（预览 → 用户确认 → 预检 → 宿主 pluginManager 热应用 / 缺席回退 dsh plugin add → 校验）+ 卸载（依赖者/受保护预检；优先 pluginManager 热卸载，link 开发包回退本地卸载）+ 清除数据 + 展示区排序（与 UI 拖动同一条数据面）。',
      features: ['install-preview', 'install', 'uninstall-preview', 'uninstall', 'purge-data', 'order'],
      tools: [installPreview, install, uninstallPreview, uninstall, purgeData, order],
    }),
  ]
}

/** 工具结果：一段文本（对象自动 JSON 化）。 */
export function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], isError: false }
}
