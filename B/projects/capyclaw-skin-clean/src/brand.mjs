/**
 * CapyClaw 品牌皮肤（skin-clean）的唯一数据源。
 *
 * 这里只放纯数据与纯函数，三种消费者共用同一份：
 *   - src/index.js（宿主半）用它收敛 cordis.patch.yml 里的 config；
 *   - build/build.mjs 把 DEFAULTS / STYLE 注入浏览器半模板；
 *   - test/skin.test.mjs 校验缺省值、长度上限与清单一致性。
 *
 * 为什么品牌文案要可配置：这套皮肤的唯一作用是「把 DSH 的标识换成自己的」，
 * 不同部署想要的字标不一样。缺省就是 CapyClaw.com / CapyClaw，
 * 需要时改 patch 的 config 即可，不用改代码。
 */

/** 包与产品元信息（build 校验 package.json 与 locale 是否与这里一致）。 */
export const SKIN = {
  id: '@capyclaw/skin-clean',
  name: 'skin-clean',
  version: '0.2.0',
  title: 'CapyClaw 品牌皮肤',
  titleEn: 'CapyClaw brand skin',
  description: '侧边栏与欢迎页使用水豚 logo，侧边栏字标 CapyClaw.com，窗口名改为 CapyClaw；只换品牌，不动配色与布局。',
  descriptionEn: 'Capybara logo in the sidebar and hero, CapyClaw.com wordmark in the sidebar, and the window title becomes CapyClaw. Brand-only: no palette or layout changes.',
  /** 宿主半经 client-panel 注入的页面开机全局名。 */
  bootGlobal: '__DSH_SKIN_CLEAN__',
}

/**
 * 首次安装（或 config 未给）时的缺省文案。
 *
 * 值会以 JSON 注入浏览器半，因此必须是可安全序列化的普通字符串；
 * 运行时若宿主注入了 __DSH_SKIN_CLEAN__，以注入值为准。
 *
 * headline 同时是「产品名」：它既是欢迎页标题，也是 document.title
 * （Electron 宿主里 document.title 就是窗口标题，任务栏/Alt+Tab 显示的名字）。
 * 所以改产品名只改这一处，不需要再加第三个配置项。
 */
export const DEFAULTS = {
  brand: 'CapyClaw.com',
  headline: 'CapyClaw',
}

/**
 * 文案长度上限（字符数）。
 *
 * 侧边栏字标 17px、欢迎页标题 30px，都是固定字号：文案过长会撑破布局，
 * 所以宿主侧先夹住，而不是等用户看到折行。
 */
export const LIMITS = {
  brand: 32,
  headline: 24,
}

/**
 * 视觉常量：只影响品牌字标与 logo 底板，不参与主题配色。
 *
 * 字标用渐变字（background-clip:text）排版，颜色取主题 token，
 * 所以深浅色主题都成立；markFrom / markTo 只给侧栏前置小徽标用；
 * logoTile 是 logo（src/logo.svg，水豚抱橘子）下面的圆角底板颜色 ——
 * 图形本身是深棕+赭石，直接压在深色侧栏上会糊，垫一层原本的米蓝才读得出来。
 */
export const STYLE = {
  font: 'ui-sans-serif,system-ui,"Segoe UI Variable Display","Segoe UI",sans-serif',
  markFrom: '#5eead4',
  markTo: '#818cf8',
  logoTile: '#EEF3FA',
}

/**
 * 把用户可写的文案收敛成能安全放进 CSS `content:"…"` 的字符串。
 *
 * config 是手写 YAML，任何值都可能出现：
 *   - 非字符串 → 用缺省值；
 *   - 控制字符、双引号、反斜杠 → 去掉（否则会破坏 CSS 字符串或让字标消失）；
 *   - 连续空白 → 压成一个空格；首尾空白 → 去掉；
 *   - 超长 → 截到上限（再 trim 一次，避免截出尾随空格）。
 *
 * @param {unknown} value 用户输入
 * @param {string} fallback 缺省值
 * @param {number} maxLength 字符上限
 * @returns {string}
 */
export function cleanText(value, fallback, maxLength) {
  if (typeof value !== 'string') return fallback
  const text = value
    /* eslint-disable-next-line no-control-regex -- 这里就是要吃掉控制字符 */
    .replace(/[\u0000-\u001f\u007f"\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return fallback
  return text.length > maxLength ? text.slice(0, maxLength).trim() : text
}

/**
 * 把 patch 里的 config 收敛成浏览器半能直接用的形状。
 *
 * 返回对象一定同时带 brand / headline 两个非空字符串，
 * 浏览器半不需要再判空；两边都不做二次猜测，避免同一份配置两处解释。
 *
 * @param {unknown} config cordis.patch.yml 中的 config
 * @returns {{brand: string, headline: string}}
 */
export function normalizeConfig(config) {
  const source = config !== null && typeof config === 'object' ? config : {}
  return {
    brand: cleanText(source.brand, DEFAULTS.brand, LIMITS.brand),
    headline: cleanText(source.headline, DEFAULTS.headline, LIMITS.headline),
  }
}
