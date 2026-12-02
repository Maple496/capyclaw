/** 工具面组合根：能力声明 → 注册表 → 对外导出的唯一入口。 */
import { CAPABILITIES } from './capabilities/index.mjs'
import { createRegistry } from './kernel/registry.mjs'

export { CAPABILITIES, createRegistry }

/**
 * 能力路由卡（docs/能力路由规范.md）：由 relay 挂到 registry.ROUTING，tool-host 渲染进
 * 未锁定会话的系统提示路由表——模型据此把「做一份PPT/加一页/改这页」对上 ppt 领域。
 */
export const ROUTING = {
  title: 'PPT 工作台',
  whenToUse: '做幻灯片/演示文稿——写大纲、成稿、改页、加图表/图片/元素、导出 pptx',
  triggers: ['做一份PPT', '演示文稿', '加一页', '改这页', '这页排版', '导出pptx'],
  entryTools: ['ppt_capabilities', 'ppt_outline', 'ppt_write'],
  notFor: ['Word/长文档成稿', 'Excel 表格计算', '网页操作'],
  skill: 'pptist-api',
  order: 30,
}

export const registry = Object.assign(createRegistry(CAPABILITIES), { ROUTING })
export const {
  TOOLS,
  TOOL_IMPL,
  TOOL_META,
  FEATURES,
  CAPABILITIES: CAPABILITY_LIST,
} = registry
