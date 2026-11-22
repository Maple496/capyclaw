/** 元素插入能力：表格 / 图片 / 分隔线 / 分页符 / 列表（零读直推）+ 按 id 更新（镜像）。 */
import fs from 'node:fs'
import path from 'node:path'
import { defineCapability, defineTool } from '../kernel/define.mjs'
import { okText, putAsset } from '../../bridge-client.mjs'
import { tableElement, imageElement } from '../../../core/blocks.js'
import { readMirror, writeMirror, normalizeZones } from '../domains/mirror.mjs'

/** 本地文件扩展名 → content-type（SVG 也支持：编辑器按图片渲染）。 */
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
}

/**
 * 本地图片 → relay 资产仓库：读文件、POST /assets、拿回 `/assets/<sha256>`。
 * 这一步以前没有入口，模型得自己读源码找上传端点，再手工 HTTP POST。
 */
async function uploadLocalImage(filePath) {
  const file = path.resolve(String(filePath))
  const ext = path.extname(file).toLowerCase()
  const contentType = IMAGE_MIME[ext]
  if (!contentType) throw new Error(`不支持的图片格式：${ext || '(无扩展名)'}（支持 png/jpg/gif/webp/svg）`)
  let bytes
  try {
    bytes = fs.readFileSync(file)
  } catch (error) {
    throw new Error(`读取图片失败：${file}（${error.code || error.message}）`)
  }
  const asset = await putAsset(bytes, contentType)
  if (!asset || !asset.url) throw new Error('资产上传失败：relay 没有返回 url')
  return { url: asset.url, bytes: bytes.length, contentType }
}


/** 直推追加：一条 appendElementList 指令，不读镜像（延迟与文档大小无关）。 */
async function appendElements(ctx, els, title) {
  await ctx.editor.require()
  return ctx.doc.write([{ cmd: 'appendElementList', args: [els] }], title)
}

/** 结构元素通用前后缀：空行 + 元素 + 换行。 */
const wrap = (el) => [{ value: '' }, el, { value: '\n' }]

export const elementCapability = defineCapability({
  id: 'element',
  title: '元素插入',
  description: '向正文末尾插入结构化元素：表格（自动列宽）、图片（dataURL/URL/assets 引用）、分隔线、分页符、列表、按 id 更新。',
  tags: ['content'],
  requires: ['doc', 'editor'],
  features: ['element.insert'],
  tools: [
    defineTool({
      name: 'canvas_insert_table',
      description: '插入表格：headers + rows，列宽按内容自适应，表头默认底色。零读直推，追加到正文末尾。',
      inputSchema: {
        type: 'object',
        properties: {
          headers: { type: 'array', items: { type: 'string' }, description: '表头（空数组则无表头行）' },
          rows: { type: 'array', items: { type: 'array', items: {} }, description: '数据行（每行单元格可为字符串/数字）' },
          header_background: { type: 'string', description: '表头底色（默认 #eef1f5）' },
          content_width: { type: 'number', description: '内容区宽度（默认 554）' },
          title: { type: 'string' },
        },
        required: ['rows'],
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.0.0',
      handler: async (args, ctx) => {
        const el = tableElement(args.headers || [], args.rows || [], args)
        const r = await appendElements(ctx, wrap(el), args.title || '插入表格')
        return okText(r, `已插入表格（${(args.rows || []).length} 行 × ${el.colgroup.length} 列）`)
      },
    }),
    defineTool({
      name: 'canvas_insert_image',
      description: '插入图片：src 接受 dataURL / http(s) URL / relay /assets 引用；也可直接给本地文件 path（服务端上传到 /assets 后插入，推荐给生成的 PNG/SVG）。零读直推，追加到正文末尾。',
      inputSchema: {
        type: 'object',
        properties: {
          src: { type: 'string', description: 'dataURL / http(s) URL / /assets 引用（与 path 二选一）' },
          path: { type: 'string', description: '本地图片路径（png/jpg/gif/webp/svg）：服务端读取并上传到 relay 资产仓库' },
          width: { type: 'number', description: '显示宽（默认 480）' },
          height: { type: 'number', description: '显示高（默认 270）' },
          caption: { type: 'string', description: '题注' },
          title: { type: 'string' },
        },
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.0.0',
      handler: async (args, ctx) => {
        let src = args.src
        let note = ''
        if (!src && args.path) {
          const uploaded = await uploadLocalImage(args.path)
          src = uploaded.url
          note = `（${Math.round(uploaded.bytes / 1024)}KB 已上传为 ${src}）`
        }
        if (!src) throw new Error('需要 src（dataURL/URL/assets 引用）或 path（本地图片）')
        /* 允许 `/assets/<sha>` 与带挂载前缀的 `/capyclaw/<ns>/assets/<sha>`：
         * embedded 形态插入的图片 src 一定是后者。 */
        if (!/^(data:image\/|https?:\/\/|\/(?:[^?#]*\/)?assets\/)/.test(String(src))) {
          throw new Error('src 必须是 dataURL、http(s) URL 或 /assets 引用；本地文件请用 path')
        }
        const el = imageElement(src, args.width, args.height, args.caption)
        const r = await appendElements(ctx, wrap(el), args.title || '插入图片')
        return okText(r, `已插入图片${note}`)
      },
    }),
    defineTool({
      name: 'canvas_element',
      description: '结构元素与更新：separator（分割线）/ pageBreak（分页符）/ list（列表项）零读直推；updateById 按 main 下标（推荐）或 id 改元素属性。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['separator', 'pageBreak', 'list', 'updateById'], description: '操作' },
          items: { type: 'array', items: { type: 'string' }, description: 'list：多级列表项（"1. x" / "- x" 前缀识别）' },
          index: { type: 'number', description: 'updateById：main 数组下标（0 起，canvas_read doc 可见）' },
          id: { type: 'string', description: 'updateById：元素 id（Canvas 内核不保存 id，仅历史文档可用）' },
          properties: { type: 'object', description: 'updateById：要覆盖的元素属性（如 rowFlex/color/size/width/height）' },
          title: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      kind: 'write',
      since: '1.0.0',
      handler: async (args, ctx) => {
        const action = args.action
        if (action === 'separator') {
          /* 用编辑器原生 separator 命令插入真正的分割线元素。
           * 旧实现往正文塞 28 个 '─' 字符：文字投影里变成正文，模型还要 replace_text 清掉。 */
          await ctx.editor.require()
          const r = await ctx.doc.write([{ cmd: 'separator', args: [] }], args.title || '分割线')
          return okText(r, '已插入分割线')
        }
        if (action === 'pageBreak') {
          const r = await appendElements(ctx, [{ type: 'pageBreak', value: '' }], args.title || '分页符')
          return okText(r, '已完成 pageBreak')
        }
        if (action === 'list') {
          const items = (args.items || []).map(String)
          if (!items.length) throw new Error('list 需要 items')
          const els = []
          items.forEach((item) => {
            const m = item.match(/^(\d+)[.、)]\s*(.*)$/)
            els.push({ value: m ? `${m[1]}. ${m[2]}` : `• ${item.replace(/^[-•]\s*/, '')}` })
            els.push({ value: '\n' })
          })
          const r = await appendElements(ctx, els, args.title || '列表')
          return okText(r, '已完成 list')
        }
        if (action === 'updateById') {
          /* Canvas 内核不保留元素 id（未知字段被剥离），所以按「位置」定位才是可靠入口；
           * id 仅作为历史兼容保留（导入的文档可能带 id）。 */
          const doc = normalizeZones(await readMirror(ctx))
          const props = args.properties && typeof args.properties === 'object' ? args.properties : null
          if (!props || !Object.keys(props).length) throw new Error('updateById 需要 properties')
          if (Number.isInteger(args.index)) {
            const main = Array.isArray(doc.main) ? doc.main : []
            if (args.index < 0 || args.index >= main.length) {
              throw new Error(`index 越界：${args.index}（main 共 ${main.length} 个元素，0 起）`)
            }
            Object.assign(main[args.index], props)
            const r = await writeMirror(ctx, doc, args.title || `更新 main[${args.index}]`)
            return okText(r, `已更新 main[${args.index}]`)
          }
          if (!args.id) throw new Error('updateById 需要 index（推荐）或 id')
          let touched = 0
          const walk = (list) => {
            for (const el of list) {
              if (el && el.id === args.id) {
                Object.assign(el, props)
                touched += 1
              }
              if (el && Array.isArray(el.valueList)) walk(el.valueList)
              if (el && el.trList) for (const tr of el.trList) for (const td of (tr && tr.tdList) || []) walk(td.value)
            }
          }
          walk(doc.main)
          if (!touched) {
            throw new Error(
              `没有 id=${args.id} 的元素。Canvas 内核不保存元素 id，请改用 index（canvas_read doc 里的 main 下标）。`,
            )
          }
          const r = await writeMirror(ctx, doc, args.title || `更新 ${args.id}`)
          return okText(r, `已更新 ${touched} 处`)
        }
        throw new Error(`未知 action：${action}`)
      },
    }),
  ],
})
