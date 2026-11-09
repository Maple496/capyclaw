/** 工具面回归：光标类命令拦截 + 表格列宽入口（session-e00373e5 的三个根因）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CURSOR_ONLY, isCursorOnly, cursorHint, COMMAND_NAMES,
} from '../src/core/commands.js'
import { execCapability } from '../src/mcp/tools/capabilities/exec.mjs'
import { tableCapability } from '../src/mcp/tools/capabilities/table.mjs'

const toolOf = (capability, name) => capability.tools.find((t) => t.name === name)

test('光标类命令：insertTable 归入 CURSOR_ONLY 且给 canvas_insert_table 提示', () => {
  assert.equal(isCursorOnly('insertTable'), true)
  assert.match(cursorHint('insertTable'), /canvas_insert_table/)
  assert.equal(isCursorOnly('undo'), false)
  /* 每条都必须在白名单里，否则拦截代码永远走不到（拼错名字是静默失效） */
  for (const name of CURSOR_ONLY.keys()) {
    assert.ok(COMMAND_NAMES.has(name), `${name} 不在命令白名单里`)
  }
})

test('canvas_exec 拒绝光标类命令：不再返回「已执行」假成功', async () => {
  const exec = toolOf(execCapability, 'canvas_exec')
  let wrote = 0
  const ctx = {
    editor: { require: async () => true },
    doc: { write: async () => { wrote += 1; return { ok: true } } },
  }
  await assert.rejects(
    () => exec.handler({ cmds: [{ cmd: 'insertTable', args: [{ trList: [], colgroup: [] }] }] }, ctx),
    /依赖编辑器光标.*假成功/,
  )
  assert.equal(wrote, 0, '被拦截的命令不应下发到桥')
})

test('canvas_exec 放行普通命令', async () => {
  const exec = toolOf(execCapability, 'canvas_exec')
  let wrote = 0
  const ctx = {
    editor: { require: async () => true },
    doc: { write: async () => { wrote += 1; return { ok: true } } },
  }
  const out = await exec.handler({ cmds: [{ cmd: 'undo' }] }, ctx)
  assert.equal(wrote, 1)
  assert.match(out.text, /已执行 1 条命令/)
})

test('canvas_table setColWidths：按比例归一化写回 colgroup', async () => {
  const table = toolOf(tableCapability, 'canvas_table')
  const doc = {
    main: [{
      type: 'table',
      width: 554,
      colgroup: [{ width: 277 }, { width: 277 }],
      trList: [
        { height: 36, tdList: [{ colspan: 1, rowspan: 1, value: [{ value: '项目' }, { value: '\n' }] }, { colspan: 1, rowspan: 1, value: [{ value: '内容' }, { value: '\n' }] }] },
        { height: 36, tdList: [{ colspan: 1, rowspan: 1, value: [{ value: 'a' }, { value: '\n' }] }, { colspan: 1, rowspan: 1, value: [{ value: 'b' }, { value: '\n' }] }] },
      ],
    }],
  }
  let written = null
  const ctx = {
    doc: {
      read: async () => ({ doc: JSON.parse(JSON.stringify(doc)) }),
      write: async (cmds) => { written = cmds[0].args[0]; return { ok: true } },
    },
    editor: { require: async () => true },
  }
  await table.handler({ action: 'setColWidths', col_widths: [1, 3] }, ctx)
  const colgroup = written.main[0].colgroup
  assert.equal(colgroup.length, 2)
  assert.equal(colgroup.reduce((n, c) => n + c.width, 0), 554)
  assert.ok(colgroup[1].width > colgroup[0].width)
})

test('canvas_table setColWidths：列数不匹配直接报错', async () => {
  const table = toolOf(tableCapability, 'canvas_table')
  const doc = {
    main: [{
      type: 'table',
      width: 554,
      colgroup: [{ width: 277 }, { width: 277 }],
      trList: [{ height: 36, tdList: [{ colspan: 1, rowspan: 1, value: [{ value: 'a' }] }, { colspan: 1, rowspan: 1, value: [{ value: 'b' }] }] }],
    }],
  }
  const ctx = {
    doc: { read: async () => ({ doc }) , write: async () => ({ ok: true }) },
    editor: { require: async () => true },
  }
  await assert.rejects(() => table.handler({ action: 'setColWidths', col_widths: [1] }, ctx), /需要 2 个值/)
  await assert.rejects(() => table.handler({ action: 'setColWidths', col_widths: [1, -1] }, ctx), /正数/)
})
