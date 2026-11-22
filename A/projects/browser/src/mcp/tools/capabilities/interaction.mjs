/** 交互能力：点击 / 填写 / 按键 / 下拉选择 / 滚动（动作后自动返回新快照）。 */
import { defineCapability, defineTool } from '../kernel/define.mjs'
import { runTool } from '../kernel/output.mjs'

const TAB_PROP = { type: 'string', maxLength: 16, description: '目标标签页 id（缺省=当前活动标签页）' }

export const interactionCapability = defineCapability({
  id: 'interaction',
  title: '页面交互',
  tags: ['core'],
  requires: ['engine'],
  features: ['browser.interaction'],
  tools: [
    defineTool({
      name: 'browser_click',
      description: '点击元素。ref 来自最近一次快照（首选）；快照里没有的元素（无 role 的 div 按钮等）用 selector 或 text 兜底。元素已变化时报 STALE_SNAPSHOT，重新快照后用新 ref。动作成功后返回新快照。',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', maxLength: 16, description: '快照里的元素引用，如 e5（首选）' },
          selector: { type: 'string', maxLength: 300, description: 'CSS 选择器兜底，如 .next-btn' },
          text: { type: 'string', maxLength: 120, description: '可见文案兜底，如「下一步」' },
          tab: TAB_PROP,
        },
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.0.0',
      handler: async (args, ctx) => runTool(async () => {
        const out = await ctx.engine.click({ ref: args.ref, selector: args.selector, text: args.text, tab: args.tab })
        return `已点击 ${out.clicked}（标签页 ${out.tab}）${out.snapshot.authWall ? `\n⚠ ${out.snapshot.authWall}` : ''}\n\n${out.snapshot.text}`
      }),
    }),
    defineTool({
      name: 'browser_drag',
      description: '拖拽：滑块验证、拖放排序。起点可以给 ref / selector / text；终点给 toRef / toSelector / toText，或直接用 dx/dy 相对位移（滑块常用 dx）。内部按多步轨迹移动再松手，比一步到位更像人。成功后返回新快照。',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', maxLength: 16, description: '起点 ref（首选）' },
          selector: { type: 'string', maxLength: 300, description: '起点 CSS 选择器兜底' },
          text: { type: 'string', maxLength: 120, description: '起点可见文案兜底' },
          toRef: { type: 'string', maxLength: 16, description: '终点 ref' },
          toSelector: { type: 'string', maxLength: 300, description: '终点 CSS 选择器' },
          toText: { type: 'string', maxLength: 120, description: '终点可见文案' },
          dx: { type: 'number', description: '相对起点的横向位移（滑块向右为正）' },
          dy: { type: 'number', description: '相对起点的纵向位移' },
          steps: { type: 'number', description: '轨迹分几步（默认 24，越大越平滑）' },
          tab: TAB_PROP,
        },
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.2.0',
      handler: async (args, ctx) => runTool(async () => {
        const out = await ctx.engine.drag({
          ref: args.ref, selector: args.selector, text: args.text,
          toRef: args.toRef, toSelector: args.toSelector, toText: args.toText,
          dx: args.dx, dy: args.dy, steps: args.steps, tab: args.tab,
        })
        return `已拖拽 ${out.moved.from} → (${out.moved.to})，位移 ${out.moved.distance}px（标签页 ${out.tab}）${out.snapshot.authWall ? `\n⚠ ${out.snapshot.authWall}` : ''}\n\n${out.snapshot.text}`
      }),
    }),
    defineTool({
      name: 'browser_fill',
      description: '在输入框/文本域填写文字（整体替换，兼容 React/Vue 受控输入）。submit=true 时填写后按回车提交。密码框会被快照掩码显示，但填写不受影响。',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', maxLength: 16, description: '目标输入框的 ref' },
          text: { type: 'string', maxLength: 10000, description: '要填入的文字（空字符串=清空）' },
          submit: { type: 'boolean', description: '填写后按 Enter 提交（默认 false）' },
          tab: TAB_PROP,
        },
        required: ['ref', 'text'],
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.0.0',
      handler: async (args, ctx) => runTool(async () => {
        const out = await ctx.engine.fill({ ref: args.ref, text: args.text, submit: args.submit, tab: args.tab })
        return `已填写 ${out.filled}${out.submit ? ' 并回车提交' : ''}（标签页 ${out.tab}）${out.snapshot.authWall ? `\n⚠ ${out.snapshot.authWall}` : ''}\n\n${out.snapshot.text}`
      }),
    }),
    defineTool({
      name: 'browser_press',
      description: '按键。给 ref 时在指定元素上按（如输入框内 Enter），不给 ref 时对当前页面按（如 Tab / Escape / Control+a）。',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', maxLength: 40, description: '键名：Enter / Tab / Escape / ArrowDown / Control+a 等（Playwright 键名）' },
          ref: { type: 'string', maxLength: 16, description: '目标元素 ref（缺省=页面级按键）' },
          tab: TAB_PROP,
        },
        required: ['key'],
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.0.0',
      handler: async (args, ctx) => runTool(async () => {
        const out = await ctx.engine.press({ key: args.key, ref: args.ref, tab: args.tab })
        return `已按键 ${out.key}（标签页 ${out.tab}）${out.snapshot.authWall ? `\n⚠ ${out.snapshot.authWall}` : ''}\n\n${out.snapshot.text}`
      }),
    }),
    defineTool({
      name: 'browser_select',
      description: '选择下拉框（select）的选项。value 先按 <option value> 匹配，失败自动按选项文本匹配。',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', maxLength: 16, description: '目标下拉框的 ref' },
          value: { type: 'string', maxLength: 300, description: '选项的 value 或可见文本' },
          tab: TAB_PROP,
        },
        required: ['ref', 'value'],
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.0.0',
      handler: async (args, ctx) => runTool(async () => {
        const out = await ctx.engine.select({ ref: args.ref, value: args.value, tab: args.tab })
        return `已选择 ${out.selected}（标签页 ${out.tab}）${out.snapshot.authWall ? `\n⚠ ${out.snapshot.authWall}` : ''}\n\n${out.snapshot.text}`
      }),
    }),
    defineTool({
      name: 'browser_upload',
      description: '给文件上传控件（<input type="file">）设置本机文件。ref/selector 定位上传控件；files 是本机绝对路径数组（可多选），空数组=清空已选。闭环里 ppt 等套件产出的文件先物化成本机路径再传这里。成功后返回新快照。',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', maxLength: 16, description: '上传控件的 ref（首选）' },
          selector: { type: 'string', maxLength: 300, description: 'CSS 选择器兜底，如 input[type=file]' },
          files: { type: 'array', items: { type: 'string', maxLength: 1000 }, maxItems: 20, description: '本机绝对路径数组；空数组=清空已选' },
          tab: TAB_PROP,
        },
        required: ['files'],
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.3.0',
      handler: async (args, ctx) => runTool(async () => {
        const out = await ctx.engine.upload({ ref: args.ref, selector: args.selector, files: args.files, tab: args.tab })
        return `已上传 ${out.count} 个文件到 ${out.target}（标签页 ${out.tab}）：${out.uploaded.join(', ') || '(清空)'}${out.snapshot.authWall ? `\n⚠ ${out.snapshot.authWall}` : ''}\n\n${out.snapshot.text}`
      }),
    }),
    defineTool({
      name: 'browser_scroll',
      description: '滚动当前页面（默认向下 600px）。懒加载页面翻内容用它。',
      inputSchema: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['up', 'down'], description: '方向（默认 down）' },
          amount: { type: 'number', description: '像素数（默认 600）' },
          tab: TAB_PROP,
        },
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.0.0',
      handler: async (args, ctx) => runTool(async () => {
        const out = await ctx.engine.scroll({ direction: args.direction, amount: args.amount, tab: args.tab })
        return `已滚动 ${out.scrolled}（标签页 ${out.tab}）${out.snapshot.authWall ? `\n⚠ ${out.snapshot.authWall}` : ''}\n\n${out.snapshot.text}`
      }),
    }),
    defineTool({
      name: 'browser_act',
      description: '把同一页面上多个不跳转的动作打包成一次调用（最多 10 步），只返回一份最终快照——替代「一步一次往返」，每条消息省下多次模型往返。典型：填账号 + 填密码 + 勾选协议 + 选城市 + 拖滑块。注意：会跳转或整页重排的动作（提交、下单、翻页）放最后一步或单独调用；中途不重拍快照，ref 沿用打包前的快照。失败会停在该步并给出原因，仍返回最新快照。',
      inputSchema: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            maxItems: 10,
            description: '按顺序执行的动作列表',
            items: {
              type: 'object',
              properties: {
                op: { type: 'string', enum: ['click', 'fill', 'press', 'select', 'drag', 'scroll', 'wait'], description: '动作类型' },
                ref: { type: 'string', maxLength: 16, description: '目标 ref（click/fill/press/select/drag 的起点）' },
                selector: { type: 'string', maxLength: 300, description: 'click/fill/press 的 CSS 兜底；wait 时是等待的选择器' },
                text: { type: 'string', maxLength: 10000, description: 'fill 的文字；click 时是目标文案' },
                submit: { type: 'boolean', description: 'fill 之后回车提交' },
                key: { type: 'string', maxLength: 40, description: 'press 的键名，如 Enter / Tab' },
                value: { type: 'string', maxLength: 300, description: 'select 的选项 value 或文本' },
                toRef: { type: 'string', maxLength: 16, description: 'drag 的终点 ref' },
                toSelector: { type: 'string', maxLength: 300, description: 'drag 的终点选择器' },
                dx: { type: 'number', description: 'drag 的相对横向位移（滑块向右为正）' },
                dy: { type: 'number', description: 'drag 的相对纵向位移' },
                direction: { type: 'string', enum: ['up', 'down'], description: 'scroll 方向' },
                amount: { type: 'number', description: 'scroll 像素数（默认 600）' },
                ms: { type: 'number', description: 'wait 毫秒数' },
              },
              required: ['op'],
              additionalProperties: false,
            },
          },
          stopOnError: { type: 'boolean', description: '某步失败后是否停止（默认 true）' },
          tab: TAB_PROP,
        },
        required: ['steps'],
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.1.0',
      handler: async (args, ctx) => runTool(async () => {
        const out = await ctx.engine.act({ steps: args.steps, tab: args.tab, stopOnError: args.stopOnError !== false })
        const lines = out.results.map((r) => `${r.index + 1}. ${r.op || '(空)'} ${r.ok ? '✓' : `✗ ${r.error}`}`)
        const head = out.failed < 0
          ? `已连做 ${out.results.length} 步（标签页 ${out.tab}）`
          : `第 ${out.failed + 1} 步失败，此前已完成 ${out.results.filter((r) => r.ok).length} 步（标签页 ${out.tab}）`
        return `${head}\n${lines.join('\n')}${out.snapshot.authWall ? `\n⚠ ${out.snapshot.authWall}` : ''}\n\n${out.snapshot.text}`
      }),
    }),
  ],
})
