/**
 * @capyclaw/caption-map · 配置收敛（宿主半共享）
 *
 * cordis.patch.yml 的 config 经 normalizeConfig 收敛后，由 clientPanel 的
 * bootGlobals 注入成页面开机全局 __DSH_CAPTION_MAP__，浏览器半据此开关各设定。
 * bootGlobals 每次 index 渲染重放：改 config 后刷新页面生效。
 */

/** 页面开机全局键名（浏览器半读 window.__DSH_CAPTION_MAP__）。 */
export const BOOT_GLOBAL = '__DSH_CAPTION_MAP__'

/** 设定默认值：侧栏宽度固定为外壳拖拽上限（columns.ts SIDEBAR_MAX = 420）。 */
export const DEFAULTS = {
  fixedSidebarWidth: true,
}

/**
 * 收敛插件 config：只认布尔开关，缺省一律默认值。
 * @param {unknown} config cordis 行 config（可能缺省/形状不对）
 * @returns {{fixedSidebarWidth: boolean}}
 */
export function normalizeConfig(config) {
  const c = config && typeof config === 'object' ? config : {}
  return {
    fixedSidebarWidth: c.fixedSidebarWidth !== false,
  }
}
