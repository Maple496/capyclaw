/** 整体换色 op：背景 + 全部文字对比色 + 装饰形状，一次完成。
 *
 * 2026-11-10 端到端验收抓到的问题：以前「所有带 fill 的非文字元素」都刷成文字色。
 * 卡片（stat/two 版式里 277×260 的浅色块）是**文字的背景**，刷成文字色之后
 * 卡片上的数字/标签就成了同色叠同色——审计报 1.00:1，页面直接看不清。
 *
 * 现在按「这个形状是不是文字的背景」分类：
 *   - 承载文字的形状（有文字元素大部分落在它里面）→ 用**表面色**（跟背景明暗配套的浅/深灰）；
 *   - 其余（色条、圆点、线条这类装饰）→ 用文字色（或显式传的 shapes）。
 */
import { textHolder } from '../text.js'
import { contrastColor, contrastRatio, parseColor, relativeLuminance } from '../color.js'

/** 显式形状色压在文字底下也要看得清：够不上 4.5:1 就退回表面色。 */
const readable = (fg, fill) => {
  const a = parseColor(fg)
  const b = parseColor(fill)
  return !a || !b ? true : contrastRatio(a, b) >= 4.5
}

const clone = (P, i) => JSON.parse(JSON.stringify(P.getSlides()[i]))

const box = (el) => ({
  left: Number(el?.left) || 0,
  top: Number(el?.top) || 0,
  width: Number(el?.width) || 0,
  height: Number(el?.height) || 0,
})
const area = (b) => Math.max(0, b.width) * Math.max(0, b.height)
const overlap = (a, b) => Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left))
  * Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top))

/** 表面色：浅底配浅灰、深底配深蓝灰（与 PRESETS 的 card 一致）。
 *  阈值与 contrastColor 对齐（相对亮度 0.62），保证「字色/表面色」是同一套明暗判断。 */
const surfaceOf = (bg) => (relativeLuminance(bg) > 0.62 ? '#f3f4f6' : '#1b2740')

/** 这个形状是不是「文字的背景」：任一文字元素有 ≥50% 落在它里面，或它自己占了画布 15% 以上。 */
const hostsText = (shape, texts, canvasArea) => {
  if (canvasArea > 0 && area(shape) / canvasArea > 0.15) return true
  return texts.some((t) => area(t) > 0 && overlap(shape, t) / area(t) >= 0.5)
}

export const recolorOps = {
  recolor: {
    run(P, c) {
      const bg = String(c.background || '#ffffff')
      const fg = c.text ? String(c.text) : contrastColor(bg)
      const explicitShapes = c.shapes != null && c.shapes !== true && c.shapes !== null ? String(c.shapes) : null
      const shapeFill = c.shapes === null ? null : (explicitShapes || fg)
      const surface = surfaceOf(bg)
      const width = Number(P.viewportSize) || 1000
      const ratio = Number(P.viewportRatio) || 0.5625
      const canvasArea = width * width * ratio
      const n = P.getSlides().length
      for (let i = 0; i < n; i++) {
        if (Array.isArray(c.indices) && c.indices.indexOf(i) < 0) continue
        const s = clone(P, i)
        const elements = s.elements || []
        const textBoxes = elements.filter((el) => textHolder(el)).map(box)
        s.background = { type: 'solid', color: bg }
        elements.forEach((el) => {
          const holder = textHolder(el)
          if (holder) {
            el.defaultColor = fg
            if (typeof holder.content === 'string') {
              holder.content = holder.content.replace(/color:\s*[^;"']+/g, 'color: ' + fg)
            }
          }
          if (el.type === 'text' || el.fill == null) return
          /* 显式给了 shapes：调用方的意图就是「形状刷这个色」。
           * 但承载文字的卡片例外——刷上去之后字就压在它上面了（实测 #5B9BD5 卡片
           * 配白字只有 2.67:1，审计必拦）。压不住字色时退回表面色。 */
          if (explicitShapes) {
            el.fill = hostsText(box(el), textBoxes, canvasArea) && !readable(fg, explicitShapes)
              ? surface
              : explicitShapes
            return
          }
          /* 文字的背景（卡片）→ 表面色；装饰（色条/圆点）→ 文字色（c.shapes === null 时不动）。 */
          if (hostsText(box(el), textBoxes, canvasArea)) { el.fill = surface; return }
          if (shapeFill !== null) el.fill = shapeFill
        })
        P.updateSlide(i, s)
      }
    },
  },
}
