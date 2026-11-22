/**
 * deck 形状归一：服务端怎么表示「还没有稿子」和 PPTist 能接受什么，是两回事。
 *
 * - 服务端空稿子是 `{}`（连 `slides` 键都没有）；
 * - `PptApp.load({})` 会抛「数据不合法：缺少 slides 数组」，于是编辑器**保留它自带的
 *   4 页示例**，界面看起来有内容、工具却报 0 页 —— 两边都「对」，用户看到的是分裂；
 * - `PptApp.load({ slides: [] })` 才是正确的空画布（0 页）。
 *
 * 所以进 adapter 之前统一补形状，缺什么补什么，别把「没有」当成「不用改」。
 */
export function normalizeDeck(deck) {
  const doc = deck && typeof deck === 'object' && !Array.isArray(deck) ? deck : {}
  const slides = Array.isArray(doc.slides) ? doc.slides.filter((one) => one && typeof one === 'object') : []
  const title = typeof doc.title === 'string' ? doc.title : ''
  return { ...doc, title, slides }
}
