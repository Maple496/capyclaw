/**
 * 颜色域：中文色名、颜色解析、亮度与对比色。
 *
 * 这是整个仓库唯一的颜色实现；core/text、core/quick、core/audit 与
 * MCP 的 domains/color 都从这里取，避免多份色表/亮度公式漂移。
 */

export const COLORS = {
  蓝: '#5b9bd5', 蓝色: '#5b9bd5', 天蓝: '#87ceeb', 淡蓝: '#add8e6', 浅蓝: '#b3e5fc', 深蓝: '#1e3a8a',
  白: '#ffffff', 白色: '#ffffff', 黑: '#000000', 黑色: '#000000',
  灰: '#cccccc', 灰色: '#cccccc', 深灰: '#333333', 浅灰: '#f2f2f2',
  黄: '#ffe066', 淡黄: '#fffacd', 浅黄: '#fffacd', 米色: '#f5f5dc',
  红: '#d14424', 红色: '#d14424', 绿: '#2e7d32', 绿色: '#2e7d32',
  紫: '#7e57c2', 紫色: '#7e57c2', 橙: '#f0a030', 橙色: '#f0a030',
  粉: '#ffc0cb', 粉色: '#ffc0cb', 青: '#20b2aa', 青色: '#20b2aa',
  棕: '#8d6e63', 棕色: '#8d6e63',
}

/**
 * CSS 具名颜色（英文色名）。
 *
 * 为什么单独一张表：`COLORS` 是中文色名，`resolveColor` 对它做「子串最长匹配」。
 * 把英文名塞进 COLORS 会让 'whitesmoke' 之类的子串匹配串味；所以英文名只做
 * 精确匹配 + parseColor 兜底。用户写 `background: black` 时如果没人认它，
 * 后面所有亮度/对比度计算都会把黑底当白底（主题反色失效、审计失明），
 * 这也是「改个底色要跑两分钟」的根因。
 */
export const CSS_NAMED = {
  black: '#000000', white: '#ffffff', silver: '#c0c0c0', gray: '#808080', grey: '#808080',
  maroon: '#800000', red: '#ff0000', purple: '#800080', fuchsia: '#ff00ff', magenta: '#ff00ff',
  green: '#008000', lime: '#00ff00', olive: '#808000', yellow: '#ffff00', navy: '#000080',
  blue: '#0000ff', teal: '#008080', aqua: '#00ffff', cyan: '#00ffff', orange: '#ffa500',
  aliceblue: '#f0f8ff', antiquewhite: '#faebd7', aquamarine: '#7fffd4', azure: '#f0ffff',
  beige: '#f5f5dc', bisque: '#ffe4c4', blanchedalmond: '#ffebcd', blueviolet: '#8a2be2',
  brown: '#a52a2a', burlywood: '#deb887', cadetblue: '#5f9ea0', chartreuse: '#7fff00',
  chocolate: '#d2691e', coral: '#ff7f50', cornflowerblue: '#6495ed', cornsilk: '#fff8dc',
  crimson: '#dc143c', darkblue: '#00008b', darkcyan: '#008b8b', darkgoldenrod: '#b8860b',
  darkgray: '#a9a9a9', darkgrey: '#a9a9a9', darkgreen: '#006400', darkkhaki: '#bdb76b',
  darkmagenta: '#8b008b', darkolivegreen: '#556b2f', darkorange: '#ff8c00', darkorchid: '#9932cc',
  darkred: '#8b0000', darksalmon: '#e9967a', darkseagreen: '#8fbc8f', darkslateblue: '#483d8b',
  darkslategray: '#2f4f4f', darkslategrey: '#2f4f4f', darkturquoise: '#00ced1', darkviolet: '#9400d3',
  deeppink: '#ff1493', deepskyblue: '#00bfff', dimgray: '#696969', dimgrey: '#696969',
  dodgerblue: '#1e90ff', firebrick: '#b22222', floralwhite: '#fffaf0', forestgreen: '#228b22',
  gainsboro: '#dcdcdc', ghostwhite: '#f8f8ff', gold: '#ffd700', goldenrod: '#daa520',
  greenyellow: '#adff2f', honeydew: '#f0fff0', hotpink: '#ff69b4', indianred: '#cd5c5c',
  indigo: '#4b0082', ivory: '#fffff0', khaki: '#f0e68c', lavender: '#e6e6fa',
  lawngreen: '#7cfc00', lemonchiffon: '#fffacd', lightblue: '#add8e6', lightcoral: '#f08080',
  lightcyan: '#e0ffff', lightgray: '#d3d3d3', lightgrey: '#d3d3d3', lightgreen: '#90ee90',
  lightpink: '#ffb6c1', lightsalmon: '#ffa07a', lightseagreen: '#20b2aa', lightskyblue: '#87cefa',
  lightslategray: '#778899', lightslategrey: '#778899', lightsteelblue: '#b0c4de', lightyellow: '#ffffe0',
  limegreen: '#32cd32', linen: '#faf0e6', mediumblue: '#0000cd', mediumorchid: '#ba55d3',
  mediumpurple: '#9370db', mediumseagreen: '#3cb371', mediumslateblue: '#7b68ee',
  mediumturquoise: '#48d1cc', mediumvioletred: '#c71585', midnightblue: '#191970',
  mintcream: '#f5fffa', mistyrose: '#ffe4e1', moccasin: '#ffe4b5', navajowhite: '#ffdead',
  oldlace: '#fdf5e6', olivedrab: '#6b8e23', orangered: '#ff4500', orchid: '#da70d6',
  palegoldenrod: '#eee8aa', palegreen: '#98fb98', paleturquoise: '#afeeee', palevioletred: '#db7093',
  papayawhip: '#ffefd5', peachpuff: '#ffdab9', peru: '#cd853f', pink: '#ffc0cb',
  plum: '#dda0dd', powderblue: '#b0e0e6', rosybrown: '#bc8f8f', royalblue: '#4169e1',
  saddlebrown: '#8b4513', salmon: '#fa8072', sandybrown: '#f4a460', seagreen: '#2e8b57',
  seashell: '#fff5ee', sienna: '#a0522d', skyblue: '#87ceeb', slateblue: '#6a5acd',
  slategray: '#708090', slategrey: '#708090', snow: '#fffafa', springgreen: '#00ff7f',
  steelblue: '#4682b4', tan: '#d2b48c', thistle: '#d8bfd8', tomato: '#ff6347',
  turquoise: '#40e0d0', violet: '#ee82ee', wheat: '#f5deb3', whitesmoke: '#f5f5f5',
  yellowgreen: '#9acd32',
}

/** 中文色名 / CSS 颜色 → hex；最长匹配，同长度取更早出现。 */
export function resolveColor(v) {
  const s = String(v || '').trim()
  if (COLORS[s]) return COLORS[s]
  const named = CSS_NAMED[s.toLowerCase()]
  if (named) return named
  let best = null
  for (const k of Object.keys(COLORS)) {
    const idx = s.indexOf(k)
    if (idx < 0) continue
    if (!best || k.length > best.k.length || (k.length === best.k.length && idx < best.idx)) {
      best = { k, idx }
    }
  }
  return best ? COLORS[best.k] : s
}

/** #rgb / #rrggbb / rgb() / rgba() / CSS 具名颜色 → [r,g,b]；非法返回 null。 */
export function parseColor(v) {
  const s = String(v || '').trim()
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s)
  if (m) {
    const h = m[1].length === 3 ? m[1].split('').map(c => c + c).join('') : m[1]
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(s)
  if (m) return [+m[1], +m[2], +m[3]]
  const named = CSS_NAMED[s.toLowerCase()]
  if (named) return parseColor(named)
  return null
}

/** 0-255 加权亮度（WCAG 系数）。 */
export function luminance(rgb) {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
}

/** WCAG 相对亮度（sRGB → 线性）。 */
function relativeChannel(c) {
  const s = c / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

export function relativeLuminanceRgb(rgb) {
  return 0.2126 * relativeChannel(rgb[0]) + 0.7152 * relativeChannel(rgb[1]) + 0.0722 * relativeChannel(rgb[2])
}

/** 两色 WCAG 对比度（1–21，审计用）。 */
export function contrastRatio(a, b) {
  const l1 = relativeLuminanceRgb(a)
  const l2 = relativeLuminanceRgb(b)
  const hi = Math.max(l1, l2)
  const lo = Math.min(l1, l2)
  return (hi + 0.05) / (lo + 0.05)
}

/** 背景相对亮度（0-1）；无法解析时按白色处理。 */
export function relativeLuminance(bg) {
  const rgb = parseColor(bg)
  return rgb ? luminance(rgb) / 255 : 1
}

/** 浅底深字 / 深底白字。 */
export function contrastColor(bg) {
  return relativeLuminance(bg) > 0.62 ? '#1f2d3d' : '#ffffff'
}

const toHex = (rgb) => '#' + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')

/** 任意可解析的色（#rgb/#rrggbb、rgb()、英文名、中文名）→ #rrggbb；认不出返回 null。
 *  稿件里 background/accent 允许写「黑色」「navy」这类名字，落进 deck 前统一成 hex：
 *  CSS 只认 hex/rgb()，名字留在 deck 里等于编辑器不认（页面还是白底），审计也解析不了。 */
export function normalizeColor(v) {
  const rgb = parseColor(resolveColor(v))
  return rgb ? toHex(rgb) : null
}

/**
 * 把前景色往黑/白方向推到「对 bg 至少 min:1」为止，返回可用的 hex。
 *
 * 为什么需要：预设色（accent 等）是按各自的默认底色挑的。用户把整份底色改成
 * 近黑（`background: #0b1020`）时，原来的蓝 #2563eb 在深底上只有 2.9–3.4:1，
 * 小字和大数字都被审计判 contrast——而「深底自动配白字」只改了 fg/muted，没管 accent。
 * 已经在门限之上的颜色原样返回（幂等，不改变既有预设的观感）。
 */
export function ensureContrast(color, bg, min = 4.5) {
  const fg = parseColor(color)
  const back = parseColor(bg)
  if (!fg || !back) return color
  if (contrastRatio(fg, back) >= min) return String(color)
  const toward = relativeLuminance(bg) > 0.62 ? [0, 0, 0] : [255, 255, 255]
  /* 二分混合比例：找最小的可见改动（保色相），而不是直接换成黑白。
   * 目标带 0.02 余量：结果要取整成 #rrggbb，贴着门限会被四舍五入打回 4.49。 */
  const target = min + 0.02
  let lo = 0
  let hi = 1
  let best = null
  for (let i = 0; i < 18; i += 1) {
    const t = (lo + hi) / 2
    const mixed = fg.map((c, k) => c + (toward[k] - c) * t)
    if (contrastRatio(mixed, back) >= target) { best = mixed; hi = t } else { lo = t }
  }
  return best ? toHex(best) : contrastColor(bg)
}
