/**
 * @capyclaw/tool-host 插件：向同进程插件提供 ctx.toolHost。
 *
 * 同时落地“会话模式锁”这一基础设施能力：
 *   · 会话状态的存储真源是 plugin-kit 的共享模块（模式锁与顶部标签共用一份文件）；
 *   · 给 DSH tools 服务挂全局 guard（异领域调用硬拒兜底）；
 *   · 注册框架核心工具 mode_lock / mode_status（无领域，恒可见）——显式锁定入口；
 *   · 给 DSH systemPrompt 挂动态感知 section（锁定即告知模型主区工作台与交付路径）。
 * 核心工具与 guard 的注册统一走 modeGate.install(tools)（幂等）：apply 时 best-effort 挂一次，
 * 若那一刻 tools 服务尚未就绪，首个套件注册（registerWithDsh / bridge host）会再调 install 补上，
 * 故不依赖加载顺序。感知闸同理走 modeGate.installPrompt(systemPrompt)。
 * 所有经 toolHost.registerWithDsh / bridge host 注册的领域能力自动受锁约束，套件零接线。
 */
import { defineDriver } from '@capyclaw/foundation/abi'
import { getService } from '@capyclaw/foundation/service'
import { createToolHost } from '../src/index.mjs'

/* 服务解析只走基石层的唯一实现。它认识 Cordis 的隔离分支（续扫 ctx.root.store），
 * 而早先内联的裸 reflect 解析跨隔离时恒为空——「服务活着却以为缺席」。 */
const safeGet = (ctx, name) => getService(ctx, name) ?? null

export const { name, inject, apply } = defineDriver({
  name: 'tool-host',
  service: 'toolHost',
  apply(ctx, config = {}) {
    const service = createToolHost({ ...config })
    const dispose = ctx.provide('toolHost', service)

    /* 模式锁兜底闸 + 核心锁定工具（幂等）。tools 缺席则降级：稍后套件注册时经 install 补挂。
     * install 返回引用计数 disposer，必须随 driver 卸载释放，否则核心工具/guard 永驻。
     * 传 ctx 是为了挂 agent 生命周期钩子（锁定时按 agent 收窄工具面）。 */
    const tools = safeGet(ctx, 'tools')
    const gateDispose = (tools && typeof tools.register === 'function') ? service.modeGate.install(tools, ctx) : null

    /* 感知闸（幂等）：锁定会话的系统提示里注入主区工作台感知。systemPrompt 缺席则降级，
     * 稍后套件注册时经 installPrompt 补挂。disposer 同样必须随 driver 卸载释放。 */
    const systemPrompt = safeGet(ctx, 'systemPrompt')
    const promptDispose = (systemPrompt && typeof systemPrompt.section === 'function')
      ? service.modeGate.installPrompt(systemPrompt) : null

    console.log('[tool-host] ready (mode-gate enabled)')
    return () => {
      if (typeof promptDispose === 'function') promptDispose()
      if (typeof gateDispose === 'function') gateDispose()
      if (typeof dispose === 'function') dispose()
    }
  },
})