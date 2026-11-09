/** 截图能力：PNG 直接回给模型（富内容块），同时落盘保留路径。 */
import { defineCapability, defineTool } from '../kernel/define.mjs'
import { fail, ok, okBlocks } from '../kernel/output.mjs'

/** 大图挡在 MCP 体量上限之外：超过就只回路径，避免整条结果被宿主拒绝。 */
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024

const TAB_PROP = { type: 'string', maxLength: 16, description: '目标标签页 id（缺省=当前活动标签页）' }

export const screenshotCapability = defineCapability({
  id: 'screenshot',
  title: '页面截图',
  tags: ['verify'],
  requires: ['engine', 'server'],
  features: ['browser.screenshot'],
  tools: [
    defineTool({
      name: 'browser_screenshot',
      description: '当前页面截图，图片直接返回给你看（PNG，同时落盘并给出路径）；不要再调 read_image 去读它。默认视口截图；fullPage=true 截整页。工作台地址可实时观察页面。',
      inputSchema: {
        type: 'object',
        properties: {
          fullPage: { type: 'boolean', description: '是否截取整页（默认 false）' },
          tab: TAB_PROP,
        },
        additionalProperties: false,
      },
      kind: 'read',
      since: '1.0.0',
      handler: async (args, ctx) => {
        let out
        try {
          out = await ctx.engine.screenshot({ fullPage: args.fullPage, tab: args.tab })
        } catch (error) {
          return fail(error)
        }
        let workbench = ''
        try { workbench = ctx.server.url() } catch { /* 未注入则省略 */ }
        const note = `截图已保存: ${out.path}（${out.bytes} 字节）${workbench ? `\n工作台实时画面: ${workbench}` : ''}`
        if (!out.data || out.bytes > MAX_INLINE_IMAGE_BYTES) {
          return ok(`${note}\n（${out.bytes > MAX_INLINE_IMAGE_BYTES ? '图片过大' : '当前运行时未提供图像数据'}，只回路径；需要查看再用 read_image 读该文件）`)
        }
        return okBlocks([
          { type: 'image', data: out.data, mimeType: out.mimeType || 'image/png' },
          { type: 'text', text: `${note}\n上图即当前页面，直接据此判断，无需再调用 read_image。` },
        ])
      },
    }),
  ],
})
