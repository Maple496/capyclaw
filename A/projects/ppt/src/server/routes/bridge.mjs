/**
 * PPT 桥端点：协议与路由由 @capyclaw/document-workbench 提供，本文件只注入
 * PPT 的 deck 投影、VIEW_OPS 与 applyOp。
 */
import { createDocumentBridge } from '@capyclaw/document-workbench/bridge'
import { assertSessionMode } from '@capyclaw/document-workbench/session-mode'
import { BASE_PATH, VIEW_OPS } from '../constants.mjs'
import { getTuning } from '../tuning.mjs'
import {
  sanitizeAck, sanitizeClaim, sanitizePush, sanitizeShotResult, sanitizeState,
} from '../store.mjs'

export function createBridgeRoutes({ store, jsonP, applyOp, editorAvailable = true, modeRegistry = null }) {
  const tuning = getTuning()
  return createDocumentBridge({
    session: store,
    basePath: BASE_PATH,
    bridgeName: 'ppt-bridge',
    documentKey: 'deck',
    documentPath: '/deck',
    authority: 'server',
    apply: (cmd) => applyOp(jsonP, cmd),
    isViewOp: (cmd) => VIEW_OPS.has(cmd.op),
    sanitizers: {
      sanitizeAck,
      sanitizeClaim,
      sanitizePush,
      sanitizeShotResult,
      sanitizeState,
    },
    bodyLimitBytes: Number(tuning.bodyLimitBytes) || 10 * 1024 * 1024,
    watch: {
      pollMs: tuning.watchPollMs,
      timeoutSec: tuning.watchTimeoutSec,
      maxTimeoutSec: tuning.watchTimeoutMaxSec,
    },
    projectStatus: (doc) => ({
      bridge: 'ppt-workbench',
      /* headless 标志：编辑器包没装时工具面据此直接报「未安装」，不再盲等租约。 */
      editor_available: editorAvailable,
      has_deck: !!(doc.deck && Array.isArray(doc.deck.slides) && doc.deck.slides.length),
      slides: doc.deck && Array.isArray(doc.deck.slides) ? doc.deck.slides.length : 0,
    }),
    projectDocument: (doc) => ({
      deck: doc.deck || {},
      state_seq: doc.state_seq | 0,
      applied_seq: doc.applied_seq | 0,
    }),
    /* E：会话一致性校验（纵深防御）。客户端镜像时声明自己所属会话，必须与请求
     * 目标会话一致——异会话镜像响亮拒绝（409），不静默落库。规则由 PPT 注入，
     * 桥只提供通用 validateState 钩子（不为特例写死接口）。无会话声明/无会话
     * 分发（headless/旧宿主）时不启用，向后兼容。 */
    validateState: (value, ctx) => {
      if (ctx.sessionId && ctx.requestSessionId && ctx.sessionId !== ctx.requestSessionId) {
        return {
          ok: false,
          error: `会话不一致：客户端声明 ${ctx.sessionId}，请求目标 ${ctx.requestSessionId}（镜像被拒绝）`,
        }
      }
      return { ok: true }
    },
    /* F：编辑器认领闸。首次认领即把本会话固化为 ppt；已固化为别的工作台时硬拒
     * （409，指明已固化种类 + 请新开会话）。规则由 PPT 注入，桥只提供通用
     * validateClaim 钩子。无底座/无会话身份时守卫自动跳过，向后兼容。 */
    validateClaim: modeRegistry ? (ctx) => {
      try {
        assertSessionMode(ctx.sessionId, 'ppt', modeRegistry)
        return { ok: true }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    } : null,
  }).routes
}
