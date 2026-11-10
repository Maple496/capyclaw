/** 版面体检能力：不需要编辑器在线，确定性数字代替截图。 */
import { formatInspect, inspectDeck, resolveSlide } from '../../../core/inspect.js'
import { defineCapability, defineTool } from '../kernel/define.mjs'

export const inspectCapability = defineCapability({
  id: 'inspect',
  title: '版面体检',
  tags: ['read', 'layout', 'visual'],
  requires: ['deck'],
  features: ['deck.inspect'],
  tools: [
    defineTool({
      name: 'ppt_inspect',
      description: '版面体检（不需要编辑器在线）：逐元素给出位置/尺寸/字号/排了几行/需要多高/盒子多高，'
        + '标出文字溢出、越界、元素重叠、字号过小，并指出溢出的文字会压住下面哪个元素。'
        + '用户问「这页布局为什么难看」时先看这里（比截图可靠：不依赖窗口、不缩小、每次结果一样）。',
      inputSchema: {
        type: 'object',
        properties: {
          slide: {
            anyOf: [{ type: 'integer' }, { type: 'string' }],
            description: '只看某一页：页号 1 起（第 3 页写 3），也可写 #p3 / slide id / 标题片段；省略则体检整份',
          },
          verbose: {
            type: 'boolean',
            description: '连没问题的元素也逐条列出（默认只列有问题的元素；指定 slide 时该页自动全列）',
          },
        },
        additionalProperties: false,
      },
      kind: 'read',
      since: '2.5.53',
      handler: async ({ slide, verbose }, ctx) => {
        const doc = await ctx.deck.read()
        const deck = doc.deck
        const count = deck && Array.isArray(deck.slides) ? deck.slides.length : 0
        if (!count) throw new Error('当前演示文稿为空（0 页），没有可体检的版面。先用 ppt_write 写一份稿件。')
        const only = resolveSlide(deck, slide)
        if (only === -1) throw new Error(`页号越界：${slide}（共 ${count} 页，页号 1 起）`)
        if (only === -2) throw new Error(`找不到这一页：${slide}（可用页号 / #p3 / slide id / 标题片段）`)
        const report = inspectDeck(deck, { only })
        return { text: formatInspect(report, { verbose: !!verbose }) }
      },
    }),
  ],
})
