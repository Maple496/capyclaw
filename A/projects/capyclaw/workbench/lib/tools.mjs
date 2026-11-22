/**
 * capyclaw_* 工具面：子会话生命周期 + DSH 设置。
 * 全部经 tool-host DSL 声明；handler 闭包 sessionPort/ledger，不依赖 DSH exec。
 */

/**
 * @param {{ toolHost:object, sessionPort:object, ledger:object, mountPath:string, guiUrl:string }} deps
 */
export function createCapyclawCapabilities({ toolHost, sessionPort, ledger, mountPath = '/capyclaw/capyclaw', guiUrl = '/' }) {
  const { defineTool, defineCapability } = toolHost

  const openSession = defineTool({
    name: 'capyclaw_open_session',
    description: '创建一个 DSH 子会话（同一宿主进程，非独立 dsh）。可选立即发一条启动消息。新会话会自动出现在 GUI 会话列表；返回 sessionId 供后续 send_message/transcript 使用。',
    kind: 'control',
    since: '0.1.0',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '给子会话起的标题（仅本套件账本记录）' },
        cwd: { type: 'string', description: '子会话工作目录（与 workspaceId 互斥）' },
        workspaceId: { type: 'string', description: '工作区 id（与 cwd 互斥）' },
        agentPreset: { type: 'string', description: 'agent 预设' },
        prompt: { type: 'string', description: '创建后立即发送的启动消息（可选）' },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const { sessionId, agentPreset } = await sessionPort.createSession({
        cwd: args.cwd, workspaceId: args.workspaceId, agentPreset: args.agentPreset,
      })
      const title = args.title || `子会话 ${sessionId.slice(0, 8)}`
      ledger.record(sessionId, { title, cwd: args.cwd || null, agentPreset, parent: 'capyclaw' })
      let accepted = null
      if (args.prompt) {
        const r = await sessionPort.prompt({ sessionId, text: args.prompt })
        accepted = r.accepted
      }
      return {
        ok: true, sessionId, title, agentPreset, accepted,
        consoleUrl: mountPath, guiUrl,
        note: 'GUI 无会话深链：新会话已进 GUI 列表；用 capyclaw_send_message 驱动，或在套娃控制台查看转录。',
      }
    },
  })

  const sendMessage = defineTool({
    name: 'capyclaw_send_message',
    description: '向指定子会话发送一条用户消息，启动一轮 agent 工作。',
    kind: 'write',
    since: '0.1.0',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标子会话 id' },
        text: { type: 'string', description: '消息文本' },
        mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue=排队新轮；steer=转向当前轮' },
      },
      required: ['sessionId', 'text'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const r = await sessionPort.prompt({ sessionId: args.sessionId, text: args.text, mode: args.mode || 'queue' })
      return { ok: true, ...r }
    },
  })

  const listSessions = defineTool({
    name: 'capyclaw_list_sessions',
    description: '列出 DSH 会话（最新在前），并附上本套件账本里的标题/来源标记。',
    kind: 'read',
    since: '0.1.0',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      const records = await sessionPort.listSessions()
      const items = (Array.isArray(records) ? records : []).map((rec) => {
        const id = rec.sessionId || rec.id
        const meta = ledger.get(id) || {}
        return { sessionId: id, title: meta.title || rec.title || null, cwd: meta.cwd ?? rec.cwd ?? null, fromCapyclaw: !!meta, closed: !!meta.closed, raw: rec }
      })
      return { ok: true, count: items.length, items }
    },
  })

  const transcript = defineTool({
    name: 'capyclaw_session_transcript',
    description: '读取指定子会话的转录/事件（供编排器或用户查看进展）。',
    kind: 'read',
    since: '0.1.0',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: '目标子会话 id' } },
      required: ['sessionId'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const data = await sessionPort.readSession(args.sessionId)
      return { ok: true, sessionId: args.sessionId, transcript: data }
    },
  })

  const closeSession = defineTool({
    name: 'capyclaw_close_session',
    description: '关闭子会话：取消当前轮（best-effort）并在账本标记 closed。DSH 无显式销毁，会话记录仍保留。',
    kind: 'control',
    since: '0.1.0',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: '目标子会话 id' } },
      required: ['sessionId'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const r = await sessionPort.cancel(args.sessionId)
      ledger.markClosed(args.sessionId)
      return { ok: true, ...r, closed: true }
    },
  })

  const settingsGet = defineTool({
    name: 'capyclaw_settings_get',
    description: '读取 DSH 设置快照（describe）。帮用户查看当前配置。',
    kind: 'read',
    since: '0.1.0',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => ({ ok: true, settings: await sessionPort.describeSettings() }),
  })

  const settingsSet = defineTool({
    name: 'capyclaw_settings_set',
    description: '更新 DSH 设置（稀疏合并）。ns=profile 条目 id；高风险操作，需确认。revision 不符会抛 SETTINGS_CONFLICT。',
    kind: 'write',
    since: '0.1.0',
    inputSchema: {
      type: 'object',
      properties: {
        ns: { type: 'string', description: '设置命名空间（profile 条目 id）' },
        patch: { type: 'object', description: '要合并的设置补丁', additionalProperties: true },
        expectedRevision: { type: 'string', description: '乐观锁 revision（可选）' },
      },
      required: ['ns', 'patch'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const value = await sessionPort.updateSettings({ ns: args.ns, patch: args.patch, expectedRevision: args.expectedRevision })
      return { ok: true, ns: args.ns, value }
    },
  })

  return [
    defineCapability({
      id: 'capyclaw.sessions',
      title: '子会话生命周期',
      description: '在同一宿主进程内创建/驱动/查询/关闭 DSH 子会话（俄罗斯套娃的控制面）。',
      tags: ['session', 'subagent'],
      tools: [openSession, sendMessage, listSessions, transcript, closeSession],
    }),
    defineCapability({
      id: 'capyclaw.settings',
      title: 'DSH 设置',
      description: '读取/更新 DSH 设置，帮用户完成配置。',
      tags: ['settings'],
      tools: [settingsGet, settingsSet],
    }),
  ]
}
