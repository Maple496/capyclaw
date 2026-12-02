/**
 * 稿件能力：把「改 PPT」重新定义成「改稿」。
 *
 * 为什么是这四个工具而不是一堆元素操作：
 *  - 稿件是唯一真源，deck 是它的编译产物。模型只面对文字，不面对几何；
 *  - 寻址用块 id（{#p3}），不用「第几页第几个元素」——增删不漂移；
 *  - 容量/结构问题在编译时就报出来，而不是写进 deck 之后靠审计去抓；
 *  - 返回值永远带 findings：截断、丢弃、推断都必须让调用方看见。
 *
 * 元素级工具（ppt_element / ppt_shape / …）仍然存在，但那是临时层：
 * 稿件表达不了的东西（自由排版、图表、公式）才走那条路，且下次改稿会按稿件重排。
 *
 * 视觉层（底色/强调色/备注/配图）也在稿件语法里，所以「改稿把蓝底打回白」这类
 * 两套真源的接缝已经没有了：deck 是稿件的纯函数。
 */
import { defineCapability, defineTool } from '../kernel/define.mjs'
import { landImagesInOps, landImagesInSource } from '../domains/manuscript-media.mjs'

const LAYOUTS = ['cover', 'section', 'bullets', 'two', 'stat', 'table', 'chart', 'formula', 'quote', 'end']

/** 图片落地结果并进回执：findings 要让模型看见（失败不静默），落地张数也要能对上。
 *  这一步在写稿路径做，是因为编辑器的 <img> 对外链是静默失败——不给 finding，模型会以为加上了。 */
const withMedia = (r, media, findings) => {
  const merged = [...(Array.isArray(r.findings) ? r.findings : []), ...(Array.isArray(findings) ? findings : [])]
  const failed = Array.isArray(media?.failures) ? media.failures : []
  return {
    ...r,
    ...(merged.length ? { findings: merged } : {}),
    /* 图片成败单独给一个字段：只报计数时模型会当成小事跳过，报明细才会去改。 */
    ...((media?.landed || failed.length)
      ? { images: { landed: media?.landed || 0, ...(failed.length ? { failed } : {}) } }
      : {}),
  }
}

const FINDINGS_NOTE = 'findings 里 level=error 的条目会让写入被拒绝（wrote:false），warn/info 是提示但已写盘。'

const OPS_SCHEMA = {
  type: 'array',
  minItems: 1,
  maxItems: 40,
  description: '块级操作，按顺序执行；单条失败不中断，全部问题一次返回',
  items: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['replace', 'remove', 'insert', 'move'] },
      id: { type: 'string', description: '块 id（如 p3）；也接受序号「3」或标题「结论」（唯一定位），这样不必先读一遍块表' },
      title: { type: 'string', description: 'replace/insert：新的页标题' },
      text: { type: 'string', description: '块正文（不含 `## ` 标题行）：条目用 `- `，两栏用 `### `，表格用 `| a | b |`' },
      after: { type: 'string', description: 'insert/move 的锚点：放到该块之后' },
      before: { type: 'string', description: 'insert/move 的锚点：放到该块之前' },
      layout: { type: 'string', enum: LAYOUTS, description: 'replace/insert：版式；insert 省略时按内容推断，replace 省略时保持原版式' },
    },
    required: ['op'],
    additionalProperties: false,
  },
}

/** 返回给模型的东西要按「模型要读多少字」设计，不是按「人看着舒服」。
 *  旧版这里是 pretty-print JSON + stats 全套 + audit 全量，一次删页回 577 字；
 *  其中真正需要被读的只有：成没成、几页、几条、有没有 findings。
 *  审计用三元组代替整份报告（真要看细节用 ppt_audit）。 */
const compactAudit = (a) => {
  if (!a) return undefined
  const issues = Array.isArray(a.issues) ? a.issues.length : (a.issues ?? 0)
  return { pass: a.pass, score: a.score, issues }
}

const reply = (r, { withBlocks = false } = {}) => {
  const obj = {
    ok: r.ok,
    wrote: r.wrote !== false,
    ...(r.refusal ? { refusal: r.refusal } : {}),
    ...(r.inSync === false ? { inSync: false } : {}),
    ...(r.drift ? { drift: r.drift } : {}),
    ...(r.message ? { message: r.message } : {}),
    pages: r.pages,
    seq: r.seq,
    operations: r.ops,
    ...(r.patched === false ? { patched: false } : {}),
    ...(r.applied != null ? { applied: r.applied } : {}),
    ...(r.imagesLanded ? { imagesLanded: r.imagesLanded } : {}),
    ...(r.images ? { images: r.images } : {}),
    ...(r.findings && r.findings.length ? { findings: r.findings } : {}),
    ...(compactAudit(r.audit) ? { audit: compactAudit(r.audit) } : {}),
    /* 块表默认不回传：写完之后模型通常只需要知道「改没改成」。
     * 一次 9 页的块表约 1KB，每次写都带上，等于每轮都多读一页纸。 */
    ...(withBlocks && r.blocks ? { blocks: r.blocks, blockIds: r.blockIds } : {}),
  }
  return { text: JSON.stringify(obj) }
}

export const manuscriptCapability = defineCapability({
  id: 'manuscript',
  title: '稿件（唯一真源）',
  tags: ['write', 'layout', 'compose', 'edit'],
  requires: ['ms', 'assets'],
  features: ['deck.manuscript'],
  tools: [
    defineTool({
      name: 'ppt_outline',
      description: '读稿件（PPT 的唯一真源）：返回块 id 列表、每块版式与标题、编译产生的问题清单，以及稿件原文。改 PPT 前先读这里；用 ppt_edit 按块 id 改，不要用元素级工具挪坐标。',
      inputSchema: {
        type: 'object',
        properties: {
          withSource: { type: 'boolean', description: '是否返回稿件原文（默认 true）；只要块表时可传 false' },
        },
        additionalProperties: false,
      },
      kind: 'read',
      since: '2.5.0',
      handler: async ({ withSource }, ctx) => {
        const r = await ctx.ms.read()
        const text = {
          ok: r.ok,
          inSync: r.inSync,
          ...(r.drift ? { drift: r.drift } : {}),
          doc: r.doc,
          pages: r.pages,
          blocks: r.blocks,
          blockIds: r.blockIds,
          findings: r.findings,
          stats: r.stats,
        }
        if (withSource !== false) text.source = r.src
        /* 紧凑序列化：与 reply()（write/edit 回执）一致。outline 是只读投影，
         * 调用方一律 JSON.parse，缩进空白只增加传输字节（25 页约省 24%），无语义。 */
        return { text: JSON.stringify(text) }
      },
    }),

    defineTool({
      name: 'ppt_write',
      description: '用一份完整稿件成稿（替换当前 deck）。稿件是 markdown 骨架：frontmatter（title/preset）+ 每页 `## 标题 {#id layout=x}` + 条目/表格/引用。首次成稿、大改结构、或用户直接给了文字稿时用它；只改一处请用 ppt_edit。',
      inputSchema: {
        type: 'object',
        properties: {
          src: { type: 'string', description: '完整稿件文本（含 frontmatter 与所有 ## 页）' },
          force: { type: 'boolean', description: '稿件与当前 deck 不一致时是否强制覆盖（会丢掉元素级/人工改动）' },
          withBlocks: { type: 'boolean', description: '写完是否回传完整块表（默认 false，只看结果）' },
        },
        required: ['src'],
        additionalProperties: false,
      },
      kind: 'write',
      since: '2.5.0',
      handler: async ({ src, force, withBlocks }, ctx) => {
        const findings = []
        const landed = await landImagesInSource(src, ctx, findings)
        const r = await ctx.ms.write({ src: landed.text, media: landed.media, force: !!force })
        return reply(withMedia(r, landed, findings), { withBlocks: !!withBlocks })
      },
    }),

    defineTool({
      name: 'ppt_edit',
      description: '按块 id 改稿（surgical patch）：一次提交多条块级操作，服务端合并后重新编译整份 deck。改一条要点 = replace 那一块的 text，不需要重发整稿。id 也可以写序号（「3」）或标题，所以用户点名某一页时可以不先读块表。客户看见的改动只有真正变了的那几页。' + FINDINGS_NOTE,
      inputSchema: {
        type: 'object',
        properties: {
          ops: OPS_SCHEMA,
          force: { type: 'boolean', description: '是否以稿件为准重建（画布上的临时改动会丢）。默认 false 就够用——不一致时本来就会按稿件重建并报 deck-rebased' },
          withBlocks: { type: 'boolean', description: '改完是否回传完整块表（默认 false，只看结果）' },
        },
        required: ['ops'],
        additionalProperties: false,
      },
      kind: 'write',
      since: '2.5.0',
      handler: async ({ ops, force, withBlocks }, ctx) => {
        const findings = []
        const landed = await landImagesInOps(ops, ctx, findings)
        const r = await ctx.ms.write({ ops: landed.ops, media: landed.media, force: !!force })
        return reply(withMedia(r, landed, findings), { withBlocks: !!withBlocks })
      },
    }),

    defineTool({
      name: 'ppt_check',
      description: '只编译校验、不写盘：给出会截断/丢弃/推断/结构不匹配的全部问题，以及编译产物的 audit 结论。改稿前想先确认后果时用。',
      inputSchema: {
        type: 'object',
        properties: {
          src: { type: 'string', description: '要校验的稿件；省略则校验当前稿件' },
          ops: { ...OPS_SCHEMA, description: '可选：先在这些块级操作上试算，再校验结果（不会落盘）' },
        },
        additionalProperties: false,
      },
      kind: 'read',
      since: '2.5.0',
      handler: async ({ src, ops }, ctx) => {
        const findings = []
        const landedSrc = typeof src === 'string' ? await landImagesInSource(src, ctx, findings) : null
        const landedOps = Array.isArray(ops) ? await landImagesInOps(ops, ctx, findings) : null
        const r = await ctx.ms.write({
          ...(landedSrc ? { src: landedSrc.text } : {}),
          ...(landedOps ? { ops: landedOps.ops } : {}),
          dryRun: true,
        })
        /* 校验路径也要给失败明细：用户在这里试的图往往就是最终要用的那张。 */
        const merged = {
          landed: (landedSrc?.landed || 0) + (landedOps?.landed || 0),
          failed: (landedSrc?.failed || 0) + (landedOps?.failed || 0),
          failures: [...(landedSrc?.failures || []), ...(landedOps?.failures || [])],
        }
        return reply(withMedia(r, merged, findings))
      },
    }),
  ],
})
