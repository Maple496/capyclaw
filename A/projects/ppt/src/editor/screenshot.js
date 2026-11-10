/** 截图渲染：PPTist 只注入 renderSlides，contact sheet 合成由通用框架提供。 */
import { composeContactSheet } from '@capyclaw/document-workbench/screenshot'

/* 整份拼图每页的宽度：超过 8 页时必须缩，否则 canvas 宽度爆掉；但也不要缩到
 * 320px——那里面 44px 的数字只剩 14px，模型读不出来，就会改用「猜」。
 * 单页请求不受这个限制（走 indices 分支，直接给请求宽度）。 */
const SHEET_TILE = { many: 400, few: 520 }

export async function renderSheet(PptApp, view = {}) {
  if (!PptApp || !PptApp.renderSlides) throw new Error('PptApp 未就绪')
  const opts = view && typeof view === 'object' ? view : {}
  const indices = Array.isArray(opts.indices) && opts.indices.length ? opts.indices : null
  if (indices) {
    /* 单页/指定页：直接返回原图，不拼图、不缩略。 */
    const urls = await PptApp.renderSlides({
      indices,
      width: Number(opts.width) || 1200,
      format: opts.format === 'png' ? 'png' : 'jpeg',
      quality: Number(opts.quality) || 0.82,
    })
    const url = (urls || []).find(Boolean)
    if (!url) throw new Error('页面渲染失败')
    return url
  }
  const total = typeof PptApp.getSlides === 'function' ? PptApp.getSlides().length : 0
  return composeContactSheet({
    renderSlides: (options) => PptApp.renderSlides(options),
    slideCount: total,
    columns: 2,
    gap: 8,
    aspectRatio: 9 / 16,
    width: total > 8 ? SHEET_TILE.many : SHEET_TILE.few,
    renderQuality: total > 8 ? 0.5 : 0.65,
  })
}

export { composeTiles, loadImage } from '@capyclaw/document-workbench/screenshot'
