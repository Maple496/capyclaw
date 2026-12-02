/**
 * deck 形状归一：服务端怎么表示「还没有稿子」和 PPTist 能接受什么，是两回事。
 *
 * - 服务端空稿子是 `{}`（连 `slides` 键都没有）；
 * - `PptApp.load({})` 会抛「数据不合法：缺少 slides 数组」，于是编辑器**保留它自带的
 *   4 页示例**，界面看起来有内容、工具却报 0 页 —— 两边都「对」，用户看到的是分裂；
 * - `PptApp.load({ slides: [] })` 才是正确的空画布（0 页）。
 *
 * 所以进 adapter 之前统一补形状，缺什么补什么，别把「没有」当成「不用改」。
 * 同时归一 image clip：历史落库的 {type:'cover'} 不被 PPTist 识别（渲染空白），
 * 载入闸统一转 null，保证旧 deck 刷新后也能显示图片。
 */
import { normalizeImageClip } from '../core/text.js'

export function normalizeDeck(deck) {
  const doc = deck && typeof deck === 'object' && !Array.isArray(deck) ? deck : {}
  const slides = (Array.isArray(doc.slides) ? doc.slides.filter((one) => one && typeof one === 'object') : [])
    .map(cleanSlide)
  const title = typeof doc.title === 'string' ? doc.title : ''
  return { ...doc, title, slides }
}

/* 只在该页确有非法 image clip 时才克隆替换；否则原引用返回（保持「正常稿子原样保留」）。 */
function cleanSlide(s) {
  if (!Array.isArray(s.elements)) return s
  let changed = false
  const elements = s.elements.map((e) => {
    if (!e || e.type !== 'image') return e
    const clip = normalizeImageClip(e.clip)
    const orig = e.clip == null ? null : e.clip
    if (JSON.stringify(clip) === JSON.stringify(orig)) return e
    changed = true
    return { ...e, clip }
  })
  return changed ? { ...s, elements } : s
}