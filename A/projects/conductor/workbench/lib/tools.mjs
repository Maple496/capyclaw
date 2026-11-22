/**
 * conductor_* 工具面：发现 / 计划 / 执行 / 确认闸 / 状态 / 发起子会话。
 * 编排器是平级作品：这些工具与 ppt_* / browser_* 结构完全相同，只是能力范围是「调度」。
 */

const STEP_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: '描述符名（如 capyclaw.session.open）' },
    capability: { type: 'string', description: '语义能力（如 session.open）' },
    produces: { type: 'string', description: '按产出类型发现（如 session:subsession / artifact:file/pptx）' },
    args: { type: 'object', description: '调用参数', additionalProperties: true },
    preview: { type: 'string', description: '给用户看的动作预览（确认闸展示）' },
    artifactIds: { type: 'array', items: { type: 'string' }, description: '本步涉及的产物 id（授权可钉死在产物上）' },
  },
  additionalProperties: false,
}

/**
 * @param {{ toolHost:object, engine:object, store:object }} deps
 */
export function createConductorCapabilities({ toolHost, engine, store }) {
  const { defineTool, defineCapability } = toolHost

  const discover = defineTool({
    name: 'conductor_discover',
    description: '按类型/名字发现已注册的能力（公共描述符面）。返回提供方套件、调用地址、风险/确认要求。编排前先发现，不硬编码套件。',
    kind: 'read',
    since: '0.1.0',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' }, suite: { type: 'string' },
        produces: { type: 'string', description: '产出类型，支持结尾 /* 通配' },
        consumes: { type: 'string' },
        kind: { type: 'string', enum: ['read', 'write', 'control'] },
        controlMode: { type: 'string', enum: ['interface', 'browser'] },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const entries = engine.discover(args)
      return {
        ok: true, count: entries.length,
        items: entries.map((e) => ({
          name: e.descriptor.name, capability: e.descriptor.capability, suite: e.suite,
          tool: e.descriptor.tool || null, kind: e.descriptor.kind, controlMode: e.descriptor.controlMode,
          produces: e.descriptor.produces, consumes: e.descriptor.consumes,
          risk: e.descriptor.risk, confirm: e.descriptor.confirm, auth: e.descriptor.auth,
          baseUrl: e.baseUrl, surface: e.descriptor.surface || null,
        })),
      }
    },
  })

  const guide = defineTool({
    name: 'conductor_guide',
    description: '能力路由引导（注册表驱动，不硬编码套件）：从活描述符面派生「任务→手段」报告。每个已注册能力给出直接工具名 call.direct、conductor 桥接 step call.bridgeStep、所属域 domain、当前模式锁下是否可见 modeVisible、提供方工作台 surface。新套件注册后自动出现。先调它决定用哪个能力/怎么调，再加载该套件自己的 skill 获取连接/令牌等细节。',
    kind: 'read',
    since: '0.1.0',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' }, suite: { type: 'string' },
        produces: { type: 'string', description: '产出类型，支持结尾 /* 通配' },
        consumes: { type: 'string' },
        kind: { type: 'string', enum: ['read', 'write', 'control'] },
        controlMode: { type: 'string', enum: ['interface', 'browser'] },
      },
      additionalProperties: false,
    },
    handler: async (args, context) => {
      const entries = engine.discover(args)
      const modeGate = toolHost.modeGate
      const sid = context?.sessionId ?? null
      const mode = modeGate?.modeOf ? modeGate.modeOf(sid) : null
      const items = entries.map((e) => {
        const tool = e.descriptor.tool || null
        const domain = tool && modeGate?.domainOf ? modeGate.domainOf(tool) : null
        const modeVisible = modeGate?.isVisible ? modeGate.isVisible(domain, sid) : true
        return {
          name: e.descriptor.name, capability: e.descriptor.capability, suite: e.suite,
          tool, kind: e.descriptor.kind, controlMode: e.descriptor.controlMode,
          produces: e.descriptor.produces, consumes: e.descriptor.consumes,
          risk: e.descriptor.risk, confirm: e.descriptor.confirm, auth: e.descriptor.auth,
          baseUrl: e.baseUrl, surface: e.descriptor.surface || null,
          domain, modeVisible,
          call: { direct: tool, bridgeStep: { name: e.descriptor.name } },
        }
      })
      const suites = {}
      for (const e of entries) {
        const s = suites[e.suite] || (suites[e.suite] = { surface: e.descriptor.surface || null, count: 0 })
        s.count += 1
      }
      return {
        ok: true, mode, count: items.length, suites, items,
        howto: '按 produces/consumes/controlMode 匹配任务。若 call.direct 在你的工具面里就直接调；否则用 conductor_plan(steps:[call.bridgeStep]) + conductor_run 桥接。再加载提供方套件自己的 skill 获取连接/令牌等细节（引导层不硬编码这些）。',
      }
    },
  })

  const plan = defineTool({
    name: 'conductor_plan',
    description: '创建编排计划：一组按序执行的能力步骤。每步用 name/capability/produces 之一指定提供方。创建不执行；用 conductor_run 跑，遇确认闸自动停下。',
    kind: 'control',
    since: '0.1.0',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        sessionId: { type: 'string', description: '所属会话（授权不跨会话）' },
        steps: { type: 'array', items: STEP_SCHEMA, minItems: 1 },
      },
      required: ['steps'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const p = store.create({ title: args.title, sessionId: args.sessionId, steps: args.steps })
      return { ok: true, planId: p.planId, status: p.status, steps: p.steps.map((s) => ({ stepId: s.stepId, spec: s.spec, status: s.status })) }
    },
  })

  const run = defineTool({
    name: 'conductor_run',
    description: '执行计划（或单步）。高风险/不可逆步骤无授权会停在确认闸（返回 decision:confirm），需登录的步骤返回 decision:login。绝不悄悄跳过闸。',
    kind: 'write',
    since: '0.1.0',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string' },
        stepId: { type: 'string', description: '只跑这一步（缺省跑整个计划）' },
        authenticated: { type: 'boolean', description: '当前是否已确认登录态（login 闸用）' },
      },
      required: ['planId'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const r = args.stepId
        ? await engine.runStep(args.planId, args.stepId, { authenticated: args.authenticated })
        : await engine.runPlan(args.planId, { authenticated: args.authenticated })
      return { ok: true, ...r }
    },
  })

  const gate = defineTool({
    name: 'conductor_gate',
    description: '确认闸操作：approve=用户接受，签发不可变 Mandate 并（默认）续跑该步；reject=拒绝并跳过。授权绑定会话、可设有效期、可钉死产物。',
    kind: 'control',
    since: '0.1.0',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string' }, stepId: { type: 'string' },
        action: { type: 'string', enum: ['approve', 'reject'] },
        grantedBy: { type: 'string', description: '授权人（默认 user）' },
        scope: { type: 'object', description: '授权范围，如 {artifactIds:[...]}', additionalProperties: true },
        ttlMs: { type: 'number', description: '授权有效期毫秒（缺省不过期）' },
        run: { type: 'boolean', description: 'approve 后是否立即续跑（默认 true）' },
        authenticated: { type: 'boolean' },
      },
      required: ['planId', 'stepId', 'action'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const r = await engine.gate(args.planId, args.stepId, args)
      return { ok: true, ...r }
    },
  })

  const status = defineTool({
    name: 'conductor_status',
    description: '查看计划状态与事件流（会话级全程可见）。不给 planId 列出全部计划。',
    kind: 'read',
    since: '0.1.0',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string' },
        since: { type: 'number', description: '事件游标：只取该序号之后的事件' },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      if (!args.planId) return { ok: true, items: store.list().map((p) => ({ planId: p.planId, title: p.title, status: p.status, steps: p.steps.length, createdAt: p.createdAt })) }
      const p = store.require(args.planId)
      const ev = store.events(args.planId, args.since || 0)
      return { ok: true, plan: p, events: ev.events, cursor: ev.cursor }
    },
  })

  const spawn = defineTool({
    name: 'conductor_spawn_subsession',
    description: '发起一个子代理对话：按 produces:session:subsession 发现提供方（如 capyclaw-suite），在同一宿主内创建子会话并发出第一条指令。返回 sessionId，可用 capyclaw_send_message 继续驱动。',
    kind: 'control',
    since: '0.1.0',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '子会话的第一条指令（必填）' },
        title: { type: 'string' },
        cwd: { type: 'string', description: '子会话工作目录' },
        agentPreset: { type: 'string' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    handler: async (args) => engine.spawnSubsession(args),
  })

  return [
    defineCapability({
      id: 'conductor.orchestrate',
      title: '跨套件编排',
      description: '发现能力 → 编排计划 → 闸控执行 → 全程可见。编排器是平级作品，可替换/可嵌套/可嵌入。',
      tags: ['orchestration', 'gate', 'mandate'],
      tools: [discover, plan, run, gate, status],
    }),
    defineCapability({
      id: 'conductor.subsession',
      title: '子代理对话',
      description: '借子会话提供方（capyclaw-suite）发起子代理对话，协同完成工作。',
      tags: ['subagent', 'session'],
      tools: [spawn],
    }),
    defineCapability({
      id: 'conductor.guide',
      title: '能力路由引导',
      description: '注册表驱动的「任务→手段」引导：派生直接工具/桥接 step/域/模式可见性，不硬编码套件，新套件自动纳入。',
      tags: ['routing', 'guide', 'discovery'],
      tools: [guide],
    }),
  ]
}
