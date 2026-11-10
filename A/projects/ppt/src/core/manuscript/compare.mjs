/**
 * 稿件 ↔ deck 的同步判断（纯函数，可单测）。
 *
 * 为什么单独一层：这段逻辑以前写在路由里，出了两个真 bug 都测不到——
 *   1. `expandMediaRefs()` 返回的是「展开了几处」（数字），被当成 deck 用，
 *      于是「稿件期望的 deck」永远是空，`inSync` 永远 false、每次写入都挂
 *      `deck-rebased` 假警告；
 *   2. 同步比较用的是元素的原始 HTML，inline 样式也算「文字」，
 *      同一句话只是颜色不同也报「文字不一致」，读的人一脸问号。
 *
 * 现在分两层：
 *   style —— 页面底色 + 元素类型 + 原文（**不看几何**：编辑器一打开就会重排文字框高度，
 *            那是无意义漂移；但底色/字色/元素结构变了必须报，因为下次写稿会被打回）；
 *   plain —— 纯文字，只用来解释「到底哪里不一致」。
 */

const textOf = (element) => String(element?.content ?? element?.text ?? element?.value ?? '')

/** HTML → 纯文本（去标签、解实体、压空白）。 */
export function plainOf(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/p>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

export const styleProjection = (deck) => (deck?.slides || []).map((slide) => [
  String(slide?.background?.color || ''),
  (slide?.elements || []).map((element) => [String(element?.type || ''), textOf(element)]),
])

export const sameStyle = (a, b) => JSON.stringify(styleProjection(a)) === JSON.stringify(styleProjection(b))

export const plainProjection = (deck) => (deck?.slides || []).map(
  (slide) => (slide?.elements || []).map((element) => plainOf(textOf(element))),
)

export const sameText = (a, b) => JSON.stringify(plainProjection(a)) === JSON.stringify(plainProjection(b))

/**
 * 漂移原因：页数不同 / 哪一页文字不同 / 只是样式与底色变了。
 * @returns {{reason:string, slideIndex?:number, expectedText?:string, actualText?:string,
 *            expectedBackground?:string, actualBackground?:string, expected?:number, actual?:number}}
 */
export function driftHint(expected, actual) {
  const A = plainProjection(expected)
  const B = plainProjection(actual)
  if (A.length !== B.length) return { reason: 'slide-count', expected: A.length, actual: B.length }
  for (let i = 0; i < A.length; i++) {
    if (JSON.stringify(A[i]) === JSON.stringify(B[i])) continue
    const pick = (arr) => String(arr.find((one) => String(one).trim()) || '')
    return {
      reason: 'text-changed',
      slideIndex: i,
      expectedText: pick(A[i]).slice(0, 60),
      actualText: pick(B[i]).slice(0, 60),
    }
  }
  /* 文字逐页相同：差在底色 / 字色 / 元素结构上。 */
  const a = styleProjection(expected)
  const b = styleProjection(actual)
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (JSON.stringify(a[i]) === JSON.stringify(b[i])) continue
    return {
      reason: 'style-changed',
      slideIndex: i,
      expectedBackground: (a[i] || [])[0] || '',
      actualBackground: (b[i] || [])[0] || '',
    }
  }
  return { reason: 'unknown' }
}
