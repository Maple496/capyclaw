/**
 * MCP 工具契约的唯一真源（版本号）。
 *
 * 展示墙零工具：契约面是空数组（tools.mjs），版本号供 suite 清单与巡检对账。
 * 新增能力只改 tools/capabilities/index.mjs（当前为空）。
 */

/** 工具契约版本：工具名、参数、返回结构发生不兼容变化时升 major。 */
export const CONTRACT_VERSION = '1.0.0'

/** 工作台包版本。 */
export const PACKAGE_VERSION = '0.1.7'