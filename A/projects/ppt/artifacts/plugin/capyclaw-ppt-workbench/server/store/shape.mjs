/**
 * PPT 存储适配层的形状声明（M5 / checkpoint 投影通用化）。
 *
 * 内核（document-workbench / work-store）不再硬编码 deck.slides：
 * PPT 的页解释与 checkpoint 投影在这里显式声明，再传给内核——
 *   - PPT_SHAPE：写入 checkpoint payload 的形状标签（新格式）；旧 payload 无标签，
 *     投影按 deck 键兜底，保证旧 checkpoint 仍可读。
 *   - deckPages：PPT 页解释（模型侧 schema.pages 同语义，mcp 层 deck-schema.mjs 是模型入口）。
 *   - projectPptCheckpoint：checkpoint 列表投影 = 会话协议字段 + PPT 业务字段（title/slides），
 *     兼容三种历史形状：
 *       1) 新：payload.slides 为数字（summary 写入）+ payload.shape 标签；
 *       2) 旧：仅 payload.deck.slides 数组（无顶层 slides）；
 *       3) 更旧：payload.slides 本身是数组。
 */
import { sessionCheckpointFields } from '@capyclaw/document-workbench/store/projection'

export const PPT_SHAPE = 'ppt.deck'

/** PPT 页解释：接受 deck 本体（{slides}）或会话信封（{deck:{slides}}）。 */
export function deckPages(doc) {
  const deck = doc && Array.isArray(doc.slides) ? doc : (doc && doc.deck)
  return deck && Array.isArray(deck.slides) ? deck.slides : []
}

/** checkpoint 列表投影：传给 backendFor / FileStateBackend 的 project（形状声明）。 */
export function projectPptCheckpoint(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const out = sessionCheckpointFields(p)
  const deck = p.deck && typeof p.deck === 'object' ? p.deck : null
  const title = p.title || (deck && deck.title) || ''
  if (title) out.title = title
  if (typeof p.slides === 'number') out.slides = p.slides | 0
  else if (Array.isArray(p.slides)) out.slides = p.slides.length
  else if (deck && Array.isArray(deck.slides)) out.slides = deck.slides.length
  else out.slides = 0
  return out
}