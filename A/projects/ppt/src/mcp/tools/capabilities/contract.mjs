/** 契约探测能力：版本、工具清单、能力清单与运行时状态。 */
import { defineCapability, defineTool } from '../kernel/define.mjs'

export const contractCapability = defineCapability({
  id: 'contract',
  title: '契约探测',
  tags: ['meta'],
  requires: ['status', 'contract'],
  features: ['deck.contract'],
  tools: [
    defineTool({
      name: 'ppt_capabilities',
      description: '返回工作台契约版本、工具清单、能力清单、能力标签与编辑器地址。skill 加载后先调用一次；工具缺失或 major 版本不一致时停止并提示升级。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      kind: 'read',
      since: '2.0.0',
      handler: async (args, ctx) => {
        /* 地址由内核端口给：embedded 形态带基建的挂载前缀，业务不猜端口/前缀。 */
        let editorUrl = ''
        try { editorUrl = ctx.status.editorUrl } catch { /* 保持空字符串 */ }
        let runtime = { editorConnected: false, hasDeck: false, slides: 0, seq: 0 }
        try {
          const status = await ctx.status.get()
          /* headless（编辑器包未安装）：不报编辑器地址，免得用户点开一个 404。 */
          if (status.editor_available === false) editorUrl = ''
          runtime = {
            editorAvailable: status.editor_available !== false,
            editorConnected: !!status.owner,
            hasDeck: !!status.has_deck,
            slides: Number(status.slides || 0),
            seq: Number(status.seq || 0),
          }
        } catch { /* relay 不可用时仍返回静态契约 */ }
        return { text: JSON.stringify(ctx.contract.report(editorUrl, runtime), null, 2) }
      },
    }),
  ],
})
