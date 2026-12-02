/** 桥协议白名单：通用信封来自 @capyclaw/document-workbench，PPT 只需声明 deck 字段与上限。 */
import { createSessionSanitizers } from '@capyclaw/document-workbench/session'

export const MAX_CMDS = 100               // 单队指令条数上限
export const MAX_TOTAL = 8 * 1024 * 1024  // 单队总量上限（字节）
export const MAX_SHOT = 4 * 1024 * 1024   // 截图 dataURL 上限

const sanitizers = createSessionSanitizers({
  documentKey: 'deck',
  maxCmds: MAX_CMDS,
  maxTotal: MAX_TOTAL,
  maxShot: MAX_SHOT,
  maxTitle: 120,
  maxError: 2000,
  maxId: 64,
})

const {
  sanitizeAck,
  sanitizeClaim,
  sanitizePush,
  sanitizeShotResult,
  sanitizeState: baseSanitizeState,
} = sanitizers

export { sanitizeAck, sanitizeClaim, sanitizePush, sanitizeShotResult }

/** 兼容旧 API：返回 { deck, seq }；通用 bridge 会把它归一化为 value。
 * E：clientId/sessionId 原样透传，供 journal 留痕与 validateState 会话一致性校验。 */
export function sanitizeState(body) {
  const data = baseSanitizeState(body)
  return data ? { deck: data.value, seq: data.seq, clientId: data.clientId, sessionId: data.sessionId } : null
}
