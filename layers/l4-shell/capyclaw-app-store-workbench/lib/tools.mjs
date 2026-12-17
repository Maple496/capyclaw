/**
 * 工具与能力定义：只依赖 tool-host 的定义 API。工具名统一前缀「appstore_」。
 * AI 安装通道：新任务来时先 appstore_catalog / appstore_detail 读 app 简介（intro），
 * 判断「能否靠安装一个新插件解决」，再 appstore_install；安装走商店核心选出的后端
 * （当前为本地模拟后端，不联网、不动主系统；换真实后端不需要改工具面）。
 */

/**
 * @param {{ toolHost: object, store: object }} deps
 */
export function createStoreCapabilities({ toolHost, store } = {}) {
  if (!toolHost) throw new Error('[app-store] 需要 toolHost（宿主注入的共享工具面）')
  if (!store) throw new Error('[app-store] 需要 store（商店核心）')
  const { defineTool, defineCapability } = toolHost
  const since = '0.1.0'

  const catalog = defineTool({
    name: 'appstore_catalog',
    kind: 'read',
    since,
    description: '读应用商店目录：返回每个 app 的简介(intro)/能力/工具/标签/安装状态。新任务来时先用它（可带 query 关键词）判断「能否靠安装一个新 app-suite 解决」，再决定是否 appstore_install。只读、不联网。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: '关键词：匹配名称/简介/标签/工具名' },
        tag: { type: 'string', maxLength: 40 },
        installedOnly: { type: 'boolean', description: '只看已安装' },
      },
      additionalProperties: false,
    },
    handler: async (args) => text({ apps: await store.listApps(args || {}) }),
  })

  const detail = defineTool({
    name: 'appstore_detail',
    kind: 'read',
    since,
    description: '读单个 app 的完整详情：简介、能力清单、工具清单、版本/作者/许可证/信息源、安装记录。安装前用它确认这个插件确实覆盖当前任务。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', maxLength: 80 } },
      required: ['id'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const app = await store.getApp(args.id)
      if (!app) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'NOT_FOUND', error: `目录中没有这个 app：${args.id}` }) }], isError: true }
      return text(app)
    },
  })

  const install = defineTool({
    name: 'appstore_install',
    kind: 'write',
    since,
    description: 'AI 安装通道：安装目录中的一个 app-suite。先用 appstore_catalog/appstore_detail 读简介确认匹配再装。当前为本地演示后端（模拟安装、不联网、不影响主系统）；接入真实后端后同一条工具即走真实安装。返回安装记录与生效说明。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', maxLength: 80 } },
      required: ['id'],
      additionalProperties: false,
    },
    handler: async (args) => {
      try {
        const { app, record } = await store.install(args.id)
        return text({ ok: true, app, record, note: record.simulated ? '本地演示安装：已登记到商店「已安装」区并参与展示排序；真实生效链路待接真实后端。' : '已安装并生效。' })
      } catch (error) {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: error.code || 'INSTALL_FAILED', error: error.message }) }], isError: true }
      }
    },
  })

  const uninstall = defineTool({
    name: 'appstore_uninstall',
    kind: 'write',
    since,
    description: '卸载一个已安装的 app-suite（从商店已安装区移除并清理后端副作用，同时清理展示墙孤儿条目）。目录条目保留，可再装。purgeData=true 时同时删除清单声明的应用数据目录（不可恢复）；AI 须先经用户确认才传 true，缺省 false 数据原样保留。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', maxLength: 80 },
        purgeData: { type: 'boolean', description: 'true=同时删除清单声明的应用数据目录（不可恢复）；AI 须先经用户确认才传 true。缺省 false=数据原样保留。' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    handler: async (args) => {
      try { return text({ ok: true, ...(await store.uninstall(args.id, { purgeData: args.purgeData === true })) }) }
      catch (error) { return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: error.code || 'UNINSTALL_FAILED', error: error.message }) }], isError: true } }
    },
  })

  const purgeData = defineTool({
    name: 'appstore_purge_data',
    kind: 'write',
    since,
    description: '清除一个 app 运行时产生的数据（手机同款「清除数据」，与卸载并列，不改变安装状态）：只删除清单 lifecycle.dataDirs 声明的目录，未声明的路径绝不动。不可恢复；AI 须先经用户确认才调用。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', maxLength: 80 } },
      required: ['id'],
      additionalProperties: false,
    },
    handler: async (args) => {
      try { return text({ ok: true, ...(await store.purgeData(args.id)) }) }
      catch (error) { return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: error.code || 'PURGE_FAILED', error: error.message }) }], isError: true } }
    },
  })

  const order = defineTool({
    name: 'appstore_order',
    kind: 'write',
    since,
    description: '设置已安装 app 在展示区的顺序（拖动排序的同一条数据面）：传完整 id 数组；未列出的已安装 app 追加到末尾。scope=wall 时设置主区展示墙顺序（wallOrder，surface id 序列），缺省 installed 为商店已安装区。',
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
    description: '看商店的信息源与安装后端注册表（依赖倒置的接缝）：当前启用哪些 CatalogSource / InstallBackend、是否支持实时刷新。接入新信息源后用它确认生效。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => text(await store.snapshot()),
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
      description: 'AI 安装通道 + 卸载 + 清除数据 + 展示区排序（与 UI 拖动同一条数据面）。',
      features: ['install', 'uninstall', 'purge-data', 'order'],
      tools: [install, uninstall, purgeData, order],
    }),
  ]
}

/** 工具结果：一段文本（对象自动 JSON 化）。 */
export function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], isError: false }
}
