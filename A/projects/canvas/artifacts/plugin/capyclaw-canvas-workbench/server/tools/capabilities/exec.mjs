/** 命令透传能力：白名单内的 CanvasApp.exec 原样执行（完整命令面的逃生舱）。 */
import { defineCapability, defineTool } from '../kernel/define.mjs'
import { okText } from '../../bridge-client.mjs'
import {
  validateCommands, commandCatalog, COMMAND_NAMES, isSelectionOnly,
  isCursorOnly, cursorHint,
} from '../../../core/commands.js'

/** 选区类命令的替代路径：MCP 无光标/选区，这些命令实测无效或报错。 */
const SELECTION_HINT = {
  setRange: '不需要选区——工具按文本/镜像定位',
  getRange: '不需要选区——用 canvas_read 读文档',
  rowFlex: '用 canvas_style { find, style: { align:"center" } }',
  bold: '用 canvas_style { style: { bold:true } }',
  italic: '用 canvas_style { style: { italic:true } }',
  underline: '用 canvas_style { style: { underline:true } }',
  strikeout: '用 canvas_style { style: { strikeout:true } }',
  color: '用 canvas_style { style: { color:"#..." } }',
  highlight: '用 canvas_style { style: { highlight:"#..." } }',
  size: '用 canvas_style { style: { size:20 } }',
  sizeAdd: '用 canvas_style { style: { size:N } }',
  sizeMinus: '用 canvas_style { style: { size:N } }',
  font: '用 canvas_style { style: { font:"..." } }',
  title: '用 canvas_write_document 的 heading 块，或 canvas_style 改字号',
  superscript: '当前编辑器无数据通道，MCP 不支持',
  subscript: '当前编辑器无数据通道，MCP 不支持',
  list: '当前编辑器无数据通道（列表只能选区命令），MCP 不支持改已有段落；新内容可用 bullet/number 块',
  rowMargin: '当前编辑器无数据通道（行距只能选区命令），MCP 不支持',
}
const TABLE_HINT = '用 canvas_table（镜像层，按行列操作，不需要选区）'

export const execCapability = defineCapability({
  id: 'exec',
  title: '命令透传',
  description: `把 {cmd,args} 透传给 CanvasApp.exec（白名单 ${COMMAND_NAMES.size} 条：文档/表格/文字样式/搜索/页面/控件/区域/历史/图片/视图）。工具面没覆盖的组合操作走这里；依赖选区的命令会被拒绝并给出替代工具。`,
  tags: ['power'],
  requires: ['editor'],
  features: ['exec.passthrough'],
  tools: [
    defineTool({
      name: 'canvas_exec',
      description: `执行编辑器原生命令（白名单 ${COMMAND_NAMES.size} 条，分组见 canvas_commands）。cmds 是 {cmd,args} 数组；顺序执行、整批一条 undo 记录。注意：依赖编辑器选区的命令（setRange/bold/rowFlex/list/表格结构等）在 MCP 侧不可用，会被拒绝并提示用 canvas_style / canvas_table。`,
      inputSchema: {
        type: 'object',
        properties: {
          cmds: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                cmd: { type: 'string', description: '命令名（如 insertTable / separator / pageBreak）' },
                args: { type: 'array', description: '命令参数数组' },
              },
              required: ['cmd'],
            },
            description: '命令数组',
          },
          title: { type: 'string' },
        },
        required: ['cmds'],
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.0.0',
      handler: async (args, ctx) => {
        const check = validateCommands(args.cmds)
        if (!check.ok) throw new Error(check.error)
        const blocked = check.cmds.find((c) => isSelectionOnly(c.cmd))
        if (blocked) {
          const hint = SELECTION_HINT[blocked.cmd]
            || (String(blocked.cmd).startsWith('table') || /Row|Col|TableCell|Td/.test(blocked.cmd) ? TABLE_HINT : '改用工具面的等价能力')
          throw new Error(
            `命令 ${blocked.cmd} 依赖编辑器选区，MCP 侧没有光标/选区，执行无效（实测报错或不生效）。${hint}`,
          )
        }
        await ctx.editor.require()
        /* 光标类命令必须在这里拦：编辑器会收下并 ack 成功，但文档不变，
         * 工具却回「已执行」——模型据此误判内容已写入（详见 core/commands.js
         * CURSOR_ONLY 的注释）。 */
        const cursorBlocked = check.cmds.find((c) => isCursorOnly(c.cmd))
        if (cursorBlocked) {
          throw new Error(
            `命令 ${cursorBlocked.cmd} 依赖编辑器光标，MCP 侧没有光标：下发会被编辑器接受但文档不会变化（假成功）。${cursorHint(cursorBlocked.cmd)}`,
          )
        }
        const r = await ctx.doc.write(check.cmds, args.title || '透传命令')
        return okText(r, `已执行 ${check.cmds.length} 条命令`)
      },
    }),
    defineTool({
      name: 'canvas_commands',
      description: '列出全部可用命令（分组 + 说明）：写 canvas_exec 前先看这里。标注「需选区」的命令 MCP 不可用。',
      inputSchema: {
        type: 'object',
        properties: {
          group: { type: 'string', description: '只看某组：doc/table/text/search/page/control/area/history/image/view' },
        },
        additionalProperties: false,
      },
      kind: 'read',
      since: '1.0.0',
      handler: async (args, ctx) => {
        const groups = commandCatalog().filter((g) => !args.group || g.id === args.group)
        if (args.group && !groups.length) throw new Error(`未知分组：${args.group}`)
        const lines = []
        for (const g of groups) {
          lines.push(`## ${g.id} —— ${g.title}${g.viewOnly ? '（视图，不改文档）' : ''}${g.bridge ? '（桥层合成）' : ''}`)
          for (const c of g.commands) {
            const mark = isSelectionOnly(c.name)
              ? '  ⚠ 需选区·MCP 不可用'
              : (isCursorOnly(c.name) ? `  ⚠ 需光标·MCP 不可用（${cursorHint(c.name)}）` : '')
            lines.push(`- ${c.name}：${c.desc}${mark}`)
          }
        }
        return { text: lines.join('\n') }
      },
    }),
  ],
})
