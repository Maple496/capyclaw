/** 样式能力：按文本定位套行内样式 / 段落对齐（镜像层，不依赖编辑器选区）。 */
import { defineCapability, defineTool } from '../kernel/define.mjs'
import { okText } from '../../bridge-client.mjs'
import { readMirror, writeMirror } from '../domains/mirror.mjs'

const STYLE_KEYS = ['bold', 'italic', 'underline', 'strikeout', 'color', 'size', 'font', 'highlight', 'rowMargin']
/** 段落属性：内核按元素持久化（rowFlex 已验证可随文档写入并生效），不是选区命令。 */
const ALIGN_VALUES = ['left', 'center', 'right', 'justify']

export const styleCapability = defineCapability({
  id: 'style',
  title: '行内样式',
  description: '对包含指定文本的元素套行内样式（加粗/颜色/字号…）或段落对齐（左/中/右/两端）；定位方式是文本匹配，不需要编辑器选区。',
  tags: ['style'],
  requires: ['doc', 'editor'],
  features: ['style.inline'],
  tools: [
    defineTool({
      name: 'canvas_style',
      description: '给包含指定文本的元素套样式：find 定位（必填），style 指定要改的属性（含 align 段落对齐）。可精确匹配（exact）或多处全改（默认）。',
      inputSchema: {
        type: 'object',
        properties: {
          find: { type: 'string', description: '定位文本（元素 value 包含即命中）' },
          exact: { type: 'boolean', description: '默认 false 包含即命中；true 时元素文本需完全相等' },
          style: {
            type: 'object',
            description: '样式属性：bold/italic/underline/strikeout(boolean)、color/highlight/font(string)、size(number)、rowMargin(行距)、align(left/center/right/justify)',
            properties: {
              bold: { type: 'boolean' },
              italic: { type: 'boolean' },
              underline: { type: 'boolean' },
              strikeout: { type: 'boolean' },
              color: { type: 'string' },
              highlight: { type: 'string' },
              font: { type: 'string' },
              size: { type: 'number' },
              rowMargin: { type: 'number', description: '行距倍数（1/1.5/2…，段落属性）' },
              align: { type: 'string', enum: ALIGN_VALUES, description: '段落对齐：left/center/right/justify（写 rowFlex，随文档持久化）' },
            },
            additionalProperties: false,
          },
          title: { type: 'string' },
        },
        required: ['find', 'style'],
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.0.0',
      handler: async (args, ctx) => {
        const style = args.style || {}
        const keys = Object.keys(style).filter((k) => STYLE_KEYS.includes(k))
        const align = style.align && ALIGN_VALUES.includes(style.align) ? style.align : null
        if (style.align && !align) throw new Error(`align 只能是 ${ALIGN_VALUES.join('/')}`)
        if (!keys.length && !align) throw new Error(`style 至少包含一项：${STYLE_KEYS.join('/')} 或 align`)
        const doc = await readMirror(ctx)
        const needle = String(args.find)
        if (!needle) throw new Error('find 不能为空')
        let touched = 0
        const walk = (list) => {
          for (const el of list) {
            if (el && typeof el.value === 'string' && el.value !== '\n') {
              const hit = args.exact ? el.value === needle : el.value.includes(needle)
              if (hit) {
                for (const k of keys) el[k] = style[k]
                /* 段落对齐落到元素属性 rowFlex：内核 load 时按段落生效，不需要 setRange。 */
                if (align) el.rowFlex = align
                touched += 1
              }
            }
            if (el && Array.isArray(el.valueList)) walk(el.valueList)
            if (el && el.trList) for (const tr of el.trList) for (const td of (tr && tr.tdList) || []) walk(td.value)
          }
        }
        walk(Array.isArray(doc.main) ? doc.main : [])
        if (!touched) return { text: `未找到包含「${needle}」的文本元素` }
        const label = [...keys, ...(align ? [`align=${align}`] : [])].join('/')
        const r = await writeMirror(ctx, doc, args.title || label)
        return okText(r, align && !keys.length ? `已对齐 ${touched} 处（${align}）` : `已给 ${touched} 处文本套样式`)
      },
    }),
  ],
})
