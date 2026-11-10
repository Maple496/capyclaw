/**
 * 文字的「一把尺子」：`ppt_audit` 与 `ppt_inspect` 共用同一套估算。
 *
 * 为什么必须共用：同一页如果出现两种结论（审计说溢出、体检说没问题），
 * 模型就会去修一个本来没错的地方——这正是「看一眼第三页」花掉 175 秒的成因之一。
 *
 * 不是排版器，是量级判断：
 *  - 行高按 1.5 倍字号（PPTist 的 `.element-content{line-height:1.5}`，也是版式表里
 *    「22px 文字配 34px 框」的来源）；
 *  - 宽度按逐字 em 累加（全角 1em、数字 0.56em、小写 0.52em），比「整串按 CJK 与否
 *    一刀切」更贴近实际折行，避免中文里夹几个数字就被误判成两行；
 *  - 段落之间 PPTist 有 5px 间距（`--paragraphSpace` 默认值）。
 * 误差由调用方的门限吸收，不追求像素级一致。
 */

export const DEFAULT_FONT = 20
export const LINE_HEIGHT = 1.5
export const PARAGRAPH_GAP = 5
export const CANVAS_W = 1000
export const CANVAS_H = 562.5

/** 单个字符的宽度（em）。 */
export function emOf(char) {
  const code = char.codePointAt(0)
  if (
    (code >= 0x1100 && code <= 0x115f) ||   // 韩文首字母
    (code >= 0x2e80 && code <= 0xa4cf) ||   // 中日韩部首、标点、汉字、假名
    (code >= 0xac00 && code <= 0xd7a3) ||   // 韩文音节
    (code >= 0xf900 && code <= 0xfaff) ||   // 兼容汉字
    (code >= 0xfe30 && code <= 0xfe4f) ||   // 竖排标点
    (code >= 0xff00 && code <= 0xff60) ||   // 全角 ASCII
    (code >= 0xffe0 && code <= 0xffe6) ||   // 全角符号
    (code >= 0x1f300 && code <= 0x1f9ff)    // emoji（近似全角）
  ) return 1
  if (char === ' ' || char === '\t' || char === '\u00a0') return 0.3
  if (code >= 0x30 && code <= 0x39) return 0.56   // 0-9
  if (code >= 0x41 && code <= 0x5a) return 0.6    // A-Z
  if (code >= 0x61 && code <= 0x7a) return 0.52   // a-z
  return 0.55
}

/** 一整串文字的宽度（em）。 */
export function emUnits(text) {
  let total = 0
  for (const char of String(text == null ? '' : text)) total += emOf(char)
  return total
}

/**
 * 单段文字的估算：能排几行、要占多高。
 * @param {string} text 单段（不含换行）文字
 * @param {{width?: number, fontSize?: number}} box 文本框宽度与字号
 * @returns {{units: number, capacity: number, lines: number, need: number}}
 */
export function measureText(text, { width, fontSize = DEFAULT_FONT } = {}) {
  const w = Math.max(1, Number(width) || 0)
  const fs = Math.max(1, Number(fontSize) || DEFAULT_FONT)
  const units = emUnits(text)
  /* 每行能放的 em 数：框宽 / 字号。0.5em 下限避免宽度为 0 时除出 Infinity。 */
  const capacity = Math.max(0.5, w / fs)
  const lines = Math.max(1, Math.ceil(units / capacity))
  return { units, capacity, lines, need: Math.round(lines * fs * LINE_HEIGHT) }
}

/** HTML 里声明过的最大字号；没有则 0。 */
export function fontSizeFromHtml(html) {
  let size = 0
  for (const match of String(html || '').matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)\s*px/gi)) {
    size = Math.max(size, Number(match[1]))
  }
  return size
}

/**
 * 「这一页的字真的挤出框了吗」——审计与体检共用同一个判定。
 *
 * 为什么不能按 need > height 直接报：PPTist 的文字框 line-height 是 1.5，
 * 行盒本来就比字墨高一截（60px 的字，行盒 90px）。实测一个 60px 的数字放在 80px 的框里
 * 只溢出 10px，视觉上完全正常——报出来只会让模型去改一个没错的地方。
 * 所以只有溢出超过半行才算数；超过一整行才算 error（那是真的压到别的元素了）。
 *
 * @returns {null | {spill: number, severity: 'warning'|'error'}}
 */
export function overflowOf({ need, height, fontSize = DEFAULT_FONT }) {
  const box = Math.max(0, Number(height) || 0)
  const spill = (Number(need) || 0) - box
  const size = Number(fontSize) || DEFAULT_FONT
  /* 半行是可视阈值：再小的差值是行盒留白，不是排版事故。 */
  if (spill <= Math.max(4, size * 0.5)) return null
  return { spill: Math.round(spill), severity: spill > size ? 'error' : 'warning' }
}

/**
 * 元素上的字号：先看 content 里 inline 的 font-size，再看元素字段，最后兜底 20px。
 * @param {object} element deck 元素
 * @param {(element: object) => string} htmlOf 取文字 HTML 的函数（core/text.js 提供）
 */
export function elementFontSize(element, htmlOf = () => '') {
  const size = fontSizeFromHtml(htmlOf(element))
  if (size) return size
  return Number(
    element && (element.fontSize ?? element.style?.fontSize ?? element.text?.fontSize),
  ) || DEFAULT_FONT
}
