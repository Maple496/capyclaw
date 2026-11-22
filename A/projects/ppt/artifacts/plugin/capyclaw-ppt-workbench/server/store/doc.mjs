/** PPT 兼容层：标准会话信封 + PPT 的 deck 初始文档与标题同步。 */
import {
  applyAck as baseAck,
  applyPush as basePush,
  applyServer as baseServer,
  applyShotRequest as baseShotRequest,
  applyShotResult as baseShotResult,
  applyState as baseState,
  applyUi as baseUi,
  createSessionState,
  pendingOf,
} from '@capyclaw/document-workbench/session'

export const EMPTY_DECK = () => ({ title: '', slides: [] })

/* 空稿子也要有 `deck` 键：编辑器靠「有没有这份文档」判断要不要清空画布，
 * 缺键会被当成「还没有文档」而保留它自带的示例页（界面 4 页、工具 0 页）。
 * 老 state 文件经 DocumentSession._load 的 `{...initialDoc, ...state}` 合并后
 * 也会补上这个键。 */
export const EMPTY_DOC = () => createSessionState({ title: '', deck: EMPTY_DECK() })

export function applyPush(doc, cmds, title, now) {
  return basePush(doc, cmds, title, now)
}

export function applyServer(doc, seq, applied, error, now) {
  return baseServer(doc, seq, applied, error, {
    now,
    stateCompact: true,
    onApplied: (next) => {
      if (next.title && next.deck) next.deck.title = next.title
    },
  })
}

export function applyAck(doc, seq, applied, error, now) {
  return baseAck(doc, seq, applied, error, now)
}

export function applyState(doc, deck, seq, now) {
  return baseState(doc, deck, seq, { now, documentKey: 'deck' })
}

export function applyUi(doc, cmds, now) {
  return baseUi(doc, cmds, now)
}

export function applyShotRequest(doc, opts, now) {
  return baseShotRequest(doc, opts, now ? { now } : {})
}

export function applyShotResult(doc, req, data, now) {
  return baseShotResult(doc, req, data, now)
}

export { pendingOf }
