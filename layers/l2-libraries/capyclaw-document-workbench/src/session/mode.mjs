/**
 * 会话模式写闸：标准实现已收敛到 @capyclaw/plugin-kit/store/session-mode（所有工作台
 * 共用的唯一一份；存储异常一律降级 skipped，只有已固化为异种类才硬拒）。
 * 本文件只是纯转发，保持 document-workbench 的既有 import 路径稳定；逻辑勿在此重复维护。
 *
 * 会话上下文（ALS）仍在本包 ./context.mjs：调用 `bindToolsToSessionMode` 时请注入
 * `currentSession`（见该模块 JSDoc），并保持「先绑写闸、再 bindToolsToCallerSession」的顺序。
 */
export {
  createSessionModeRegistry,
  sessionModeMessage,
  claimSessionMode,
  claimOnActivate,
  assertSessionMode,
  bindToolsToSessionMode,
} from '@capyclaw/plugin-kit/store/session-mode'
