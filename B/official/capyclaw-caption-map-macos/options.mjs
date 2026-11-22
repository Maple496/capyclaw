/** 配置归一（host → bootGlobals 共用）：只认布尔 fixedSidebarWidth，其余忽略。
 *  默认关：宿主 mac 侧栏默认 280（columns.ts SIDEBAR_DEFAULT），锁上限 420 会恒最宽。 */
export const BOOT_GLOBAL = '__DSH_CAPTION_MAP_MACOS__'
export const DEFAULTS = { fixedSidebarWidth: false }

export function normalizeConfig(config) {
  const c = config && typeof config === 'object' ? config : {}
  return { fixedSidebarWidth: c.fixedSidebarWidth === true }
}
