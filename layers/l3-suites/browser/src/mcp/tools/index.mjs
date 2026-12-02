/**
 * 工具组装：能力 → registry → TOOLS/TOOL_IMPL/契约。
 * relay 与测试都从这里拿工具面。
 */
import { createRegistry } from './kernel/registry.mjs'
import { CAPABILITIES } from './capabilities/index.mjs'

export { createRegistry } from './kernel/registry.mjs'
export { CAPABILITIES } from './capabilities/index.mjs'

/**
 * 能力路由卡（docs/能力路由规范.md）：由 relay 在装载工具面时挂到 registry.ROUTING，
 * tool-host 把它渲染进未锁定会话的系统提示路由表——模型据此把「打开某网站/搜一下/
 * 登录/填表单」对上 browser 领域，而不是拿 shell 或别的领域工具硬凑。
 * whenToUse 写人话，triggers 写用户真实说法，entryTools 写进领域的第一步。
 */
export const ROUTING = {
  title: '浏览器',
  whenToUse: '互联网上的动作——打开网址/某个网站（含「我的 bilibili」这类账号页面）、搜索、登录、点链接/按钮、填表单、抓取页面上看到的内容',
  triggers: ['打开某网站', '打开我的 <网站名>', '搜一下', '登录', '填表单', '点网页上的按钮', '网页截图', '抓取页面内容'],
  entryTools: ['browser_status', 'browser_navigate', 'browser_snapshot'],
  /* 「打开某个程序/窗口、点桌面图标」属于 rsp 领域——两边各写一条，防止
   * 2026-11-27 那次「打开网站被判成桌面 GUI 动作」再发生。 */
  notFor: ['本机桌面 GUI 动作（打开程序/窗口、点桌面图标，用 rsp 领域）', '本机文件读写', '文档成稿'],
  skill: 'browser',
  order: 20,
}

export const registry = Object.assign(createRegistry(CAPABILITIES), { ROUTING })
export const { TOOLS, TOOL_IMPL, TOOL_META, FEATURES } = registry
