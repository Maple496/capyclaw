/**
 * 工具组装：能力 → registry → TOOLS/TOOL_IMPL/契约。
 * relay 与测试都从这里拿工具面。
 */
import { createRegistry } from './kernel/registry.mjs'
import { CAPABILITIES } from './capabilities/index.mjs'

export { createRegistry } from './kernel/registry.mjs'
export { CAPABILITIES } from './capabilities/index.mjs'

/**
 * 能力路由卡（docs/能力路由规范.md）：由 relay 挂到 registry.ROUTING，tool-host 渲染进
 * 未锁定会话的系统提示路由表——模型据此把「写一篇文档/写稿/加表格/排版」对上 canvas 领域。
 */
export const ROUTING = {
  title: 'Canvas 文档',
  whenToUse: '写文档/稿件——正文与标题层级、表格、图片、样式，在主区画布里成稿并导出',
  triggers: ['写一篇文档', '写稿', '改成稿', '加个表格', '排版', '导出文档'],
  entryTools: ['canvas_capabilities', 'canvas_read', 'canvas_write_document'],
  notFor: ['PPT 幻灯片', 'Excel 表格计算', '网页操作'],
  skill: 'canvasist-api',
  order: 40,
}

export const registry = Object.assign(createRegistry(CAPABILITIES), { ROUTING })
export const { TOOLS, TOOL_IMPL, TOOL_META, FEATURES } = registry
