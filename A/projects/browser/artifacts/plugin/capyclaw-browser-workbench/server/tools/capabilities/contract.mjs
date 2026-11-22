/** 契约探测能力：版本、工具清单、能力清单与引擎状态。 */
import { defineCapability, defineTool } from '../kernel/define.mjs'
import { runTool } from '../kernel/output.mjs'

export const contractCapability = defineCapability({
  id: 'contract',
  title: '契约探测',
  tags: ['meta'],
  requires: ['engine', 'server'],
  features: ['browser.contract'],
  tools: [
    defineTool({
      name: 'browser_capabilities',
      description: '返回工作台契约版本、工具清单、能力清单与引擎状态。skill 加载后先调用一次；工具缺失或 major 版本不一致时停止并提示升级。默认紧凑模式（只给名字/状态，省 token）；需要能力描述与 tags 时传 detail="full"。',
      inputSchema: {
        type: 'object',
        properties: { detail: { type: 'string', enum: ['compact', 'full'], description: '报告详细度，默认 compact' } },
        additionalProperties: false,
      },
      kind: 'read',
      since: '1.0.0',
      handler: async (args, ctx) => runTool(async () => {
        let runtime = { engineRunning: false, tabs: 0, headless: null, evaluateEnabled: false }
        try {
          const status = await ctx.engine.status()
          runtime = {
            engineRunning: !!status.running,
            tabs: status.tabs.length,
            headless: !!status.headless,
            evaluateEnabled: !!status.evaluateEnabled,
          }
        } catch { /* 引擎未绑定时仍返回静态契约 */ }
        let workbenchUrl = ''
        try { workbenchUrl = ctx.server.url() } catch { /* 保持空 */ }
        const report = ctx.contract.report(workbenchUrl, runtime)
        if ((args && args.detail) === 'full') return JSON.stringify(report, null, 2)
        /* 紧凑模式：保留契约/状态/工具名，去掉能力描述、tags、features 等模型路由用不到的胖字段。 */
        const compact = {
          contractVersion: report.contractVersion,
          packageVersion: report.packageVersion,
          editorUrl: report.editorUrl,
          editorPath: report.editorPath,
          engineRunning: report.engineRunning,
          tabs: report.tabs,
          headless: report.headless,
          evaluateEnabled: report.evaluateEnabled,
          toolCount: report.toolCount,
          tools: (report.tools || []).map((t) => t.name),
          capabilities: (report.capabilities || []).map((c) => ({ id: c.id, tools: c.tools })),
        }
        return JSON.stringify(compact, null, 2)
      }),
    }),
  ],
})
