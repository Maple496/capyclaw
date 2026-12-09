/**
 * 工具与能力定义：只依赖 tool-host 的定义 API，不碰运行时、不碰 ctx。
 * 约定（docs/APP-STANDARD.md R6）：工具名统一前缀「demo_」，与清单 provides.tools 一致；
 * 能力 id 的命名空间就是 app id。加工具 = 在这里 defineTool，并把它挂到某个能力下。
 */

/**
 * 纯本地文本统计（字符 / 不含空白字符 / 词段 / 行 / 非空行）。
 * 不联网、不落盘：工具面与 HTTP 面共用这一份实现（单一事实来源）。
 */
export function textStats(value) {
  const source = typeof value === 'string' ? value : ''
  const chars = Array.from(source).length
  const charsNoWhitespace = Array.from(source.replace(/\s/gu, '')).length
  const trimmed = source.trim()
  const words = trimmed ? Array.from(trimmed.matchAll(/\S+/gu)).length : 0
  const lines = source === '' ? 0 : source.split(/\r\n|\r|\n/u).length
  const nonEmptyLines = lines === 0 ? 0 : source.split(/\r\n|\r|\n/u).filter((line) => line.trim() !== '').length
  return { chars, charsNoWhitespace, words, lines, nonEmptyLines }
}

/**
 * @param {{ toolHost: object, snapshot?: () => object }} deps
 */
export function createDemoCapabilities({ toolHost, snapshot = () => ({}) } = {}) {
  if (!toolHost) throw new Error('[demo] 需要 toolHost（宿主注入的共享工具面）')
  const { defineTool, defineCapability } = toolHost
  const since = '0.1.0'

  /* 示例工具：照这个形状加自己的工具；用不到就删（删了同步路由卡的 entryTools）。 */
  const ping = defineTool({
    name: 'demo_ping',
    kind: 'read', // read | write | control
    since,
    description: '演示工作台自检：返回工作台状态快照（挂载路径、版本、运行时长）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => text(snapshot()),
  })

  const stats = defineTool({
    name: 'demo_text_stats',
    kind: 'read',
    since,
    description: '统计一段文本：字符数（含与不含空白）、词段数、行数、非空行数；纯本地、不上传。',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', maxLength: 100000 } },
      required: ['text'],
      additionalProperties: false,
    },
    handler: (args) => text(textStats(args.text)),
  })

  return [
    defineCapability({
      id: 'demo.textStats',
      title: '文本统计',
      domain: 'demo',
      description: '数一段文字的字符/词段/行数：纯本地计算，不联网、不落盘。',
      features: ['stats'],
      tools: [stats],
    }),
    defineCapability({
      id: 'demo.selfCheck',
      title: '自检',
      domain: 'demo',
      description: '演示工作台的状态快照。',
      tools: [ping],
    }),
  ]
}

/** 工具结果：一段文本（对象自动 JSON 化）。失败用 { isError: true } 并带稳定的错误码。 */
export function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], isError: false }
}