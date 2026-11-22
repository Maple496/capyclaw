/** ppt 编辑器静态资产包的定位模块（无 cordis 行；server 侧按 editorDir 挂载）。 */
import { fileURLToPath } from 'node:url'

export const name = 'ppt-editor'
export const editorDir = fileURLToPath(new URL('../', import.meta.url))

/** 空操作：仅为满足插件形状闸（name/apply），本包不占 cordis 行、无运行时逻辑。 */
export function apply() {}
