/**
 * Canvas 桥端点：协议与路由由 @capyclaw/document-workbench 提供，本文件只注入
 * Canvas 的 doc 投影与编辑器权威模式（服务端只排队，编辑器应用后 ack）。
 */
import { createDocumentBridge } from '@capyclaw/document-workbench/bridge'
import { assertSessionMode } from '@capyclaw/document-workbench/session-mode'
import { BASE_PATH } from '../constants.mjs'
import { getTuning } from '../tuning.mjs'
import {
  sanitizeAck, sanitizeClaim, sanitizePush, sanitizeShotResult, sanitizeState,
} from '../store.mjs'
import { wordCountOf, memoByDoc } from '../../core/doc.js'

export function createBridgeRoutes({ store, modeRegistry = null }) {
  const tuning = getTuning()
  /* /status 是写路径的高频等待端点：words 按镜像引用 memo，O(doc) → O(1) 摊销。 */
  const wordsOf = memoByDoc(wordCountOf)
  return createDocumentBridge({
    session: store,
    basePath: BASE_PATH,
    bridgeName: 'canvas-bridge',
    documentKey: 'doc',
    documentPath: '/doc',
    authority: 'editor',
    isViewOp: () => false,
    /* E：会话一致性校验（纵深防御）。客户端镜像时声明自己所属会话，必须与请求
     * 目标会话一致——异会话镜像响亮拒绝（409），不静默落库。无会话声明/无会话
     * 分发（standalone/旧宿主）时不启用，向后兼容。 */
    validateState: (value, ctx) => {
      if (ctx.sessionId && ctx.requestSessionId && ctx.sessionId !== ctx.requestSessionId) {
        return {
          ok: false,
          error: `会话不一致：客户端声明 ${ctx.sessionId}，请求目标 ${ctx.requestSessionId}（镜像被拒绝）`,
        }
      }
      return { ok: true }
    },
    /* F：编辑器认领闸——首次认领把本会话固化为 canvas；已固化为别的工作台则 409。
     * 底座缺席（modeRegistry=null）→ 不启用，向后兼容。 */
    validateClaim: modeRegistry
      ? (ctx) => {
          try { assertSessionMode(ctx.sessionId, 'canvas', modeRegistry); return { ok: true } }
          catch (e) { return { ok: false, error: e.message } }
        }
      : null,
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
      bridge: 'canvas-workbench',
      has_doc: !!(doc.doc && Array.isArray(doc.doc.main) && doc.doc.main.length),
      words: wordsOf(doc.doc),
    }),
    projectDocument: (doc) => ({
      doc: doc.doc || { header: [], main: [], footer: [] },
      state_seq: doc.state_seq | 0,
      applied_seq: doc.applied_seq | 0,
    }),
  }).routes
}
