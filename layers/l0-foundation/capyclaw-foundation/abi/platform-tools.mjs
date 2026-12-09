/**
 * 平台工具登记表（单一真源）。
 *
 * 平台工具 = 跨领域基础设施工具：不属于任何工作台领域，也不随模式锁消失（或按各自
 * 语义显式声明是否属于「地基」）。它们的名字占住两个命名空间：
 *   · `file_*`      —— `@capyclaw/file-center`（文件中心）
 *   · `capyclaw_*`  —— `@capyclaw/capyclaw`（环境自检 / 装配）
 *
 * 约束（由 `scripts/checks/check-platform-tools.mjs` 强制，`npm run check` 内执行）：
 *   1. 保留命名空间里的工具名必须登记在这里；未登记的名字直接失败。
 *   2. 每个平台工具只允许在 owner 包里有且只有一处注册；别处再注册同名工具即失败。
 *   3. `substrate: true` 的工具必须出现在 tool-host 的 `SUBSTRATE_TOOLS` 里——那份
 *      清单从 `PLATFORM_SUBSTRATE_NAMES` 派生，不另写一份。
 *
 * 为什么单列一张表：领域套件可以随时新增，但没有东西阻止它顺手 `file_put` 一个同名
 * 工具从而劫持平台能力。名字占位 + 注册点收口把「能不能抢」变成结构问题而非约定问题。
 */

/**
 * @typedef {{
 *   name: string,
 *   owner: string,
 *   purpose: string,
 *   substrate: boolean,
 * }} PlatformTool
 */

/** @type {ReadonlyArray<PlatformTool>} */
export const PLATFORM_TOOLS = Object.freeze([
  { name: 'file_put', owner: '@capyclaw/file-center', purpose: '把文件收进文件中心，返回 @file/<id>', substrate: true },
  { name: 'file_list', owner: '@capyclaw/file-center', purpose: '列出文件中心条目（按归属/标签过滤）', substrate: true },
  { name: 'file_stat', owner: '@capyclaw/file-center', purpose: '查看条目元数据，不取字节', substrate: true },
  { name: 'file_path', owner: '@capyclaw/file-center', purpose: '把中心文件物化成宿主机路径', substrate: true },
  { name: 'file_update', owner: '@capyclaw/file-center', purpose: '改条目属性（名字/标签/可见范围）', substrate: true },
  { name: 'file_delete', owner: '@capyclaw/file-center', purpose: '删除条目（默认软删）', substrate: true },
  { name: 'file_gc', owner: '@capyclaw/file-center', purpose: '清理派生物与无引用字节', substrate: false },
  { name: 'capyclaw_setup', owner: '@capyclaw/capyclaw', purpose: '对比便携清单，给出安装计划（只读）', substrate: false },
  { name: 'capyclaw_manifest', owner: '@capyclaw/capyclaw', purpose: '展示便携启动环境清单（只读）', substrate: false },
  { name: 'capyclaw_health', owner: '@capyclaw/capyclaw', purpose: '报告已启用与已禁用的 bundle', substrate: false },
  { name: 'capyclaw_plugin_log', owner: '@capyclaw/capyclaw', purpose: '查询插件日志（本地只读）', substrate: false },
  { name: 'capyclaw_status', owner: '@capyclaw/capyclaw', purpose: '检测系统并与清单对比（只读）', substrate: false },
  { name: 'capyclaw_export_environment', owner: '@capyclaw/capyclaw', purpose: '导出当前 profile 的环境清单', substrate: false },
  { name: 'capyclaw_sync', owner: '@capyclaw/capyclaw', purpose: '预览或应用跨平台 profile 装配', substrate: false },
  { name: 'capyclaw_apps', owner: '@capyclaw/capyclaw', purpose: '列出已安装 app 与随包清单（只读）', substrate: false },
  { name: 'capyclaw_app_install', owner: '@capyclaw/capyclaw', purpose: '按 registry spec 安装 app 套件（默认 dry-run）', substrate: false },
  { name: 'capyclaw_app_uninstall', owner: '@capyclaw/capyclaw', purpose: '卸载 app，可选清理其声明的数据目录（默认 dry-run）', substrate: false },
])

/** 全部平台工具名（保留名，任何领域套件都不得占用）。 */
export const PLATFORM_TOOL_NAMES = Object.freeze(PLATFORM_TOOLS.map((tool) => tool.name))

/** 属于「地基」的平台工具名：锁定会话仍可见的跨领域基础设施。 */
export const PLATFORM_SUBSTRATE_NAMES = Object.freeze(
  PLATFORM_TOOLS.filter((tool) => tool.substrate).map((tool) => tool.name),
)

/** 平台工具占用的命名空间前缀。 */
export const PLATFORM_TOOL_PREFIXES = Object.freeze(['file_', 'capyclaw_'])

/** 名字是否落在平台工具保留命名空间内（不代表已登记）。 */
export function isPlatformToolNamespace(name) {
  return PLATFORM_TOOL_PREFIXES.some((prefix) => String(name || '').startsWith(prefix))
}

/** 名字是否已登记的平台工具。 */
export function isPlatformToolName(name) {
  return PLATFORM_TOOL_NAMES.includes(String(name || ''))
}