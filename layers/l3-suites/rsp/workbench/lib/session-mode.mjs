/**
 * rsp 会话写闸：**纯转发** `@capyclaw/plugin-kit/store/session-mode` 的标准实现
 * （2026-12-08 收敛：rsp 自带副本与 document-workbench 标准版两份合一）。
 *
 * 保留本文件自己的三个导出（有调用方）：DEFAULT_KIND / CLAIMED_BY / sessionFromExec。
 * assertSessionMode / bindToolsToSessionMode 是薄包装：保持 rsp 原有签名
 * （第三参既可是底座解析器函数、也可是底座对象），认领时带 CLAIMED_BY；
 * 会话 id 直接从工具执行上下文 exec 取（不走 document-workbench 的 ALS），
 * 没有 exec（MCP/HTTP 形态）→ 不认领、不报错。
 *
 * 生产装配已改走 suite-kit 的 `bindSessionMode` 钩子（在 lib/host.mjs 的 spec 里，
 * 于工具注册到 DSH 之前绑定）；本文件的 bindToolsToSessionMode 供测试与旧调用点使用。
 */
import {
  createSessionModeRegistry,
  assertSessionMode as standardAssertSessionMode,
  bindToolsToSessionMode as standardBindToolsToSessionMode,
} from '@capyclaw/plugin-kit/store/session-mode'

export const DEFAULT_KIND = 'rsp'
export const CLAIMED_BY = 'rsp-workbench'

/** 从工具执行上下文取调用者会话 id；没有 exec / 没有会话 → ''。 */
export function sessionFromExec(exec) {
  const id = exec?.agent?.session?.id
  return typeof id === 'string' ? id.trim() : ''
}

function rspRegistry(getWorkStore) {
  return createSessionModeRegistry(getWorkStore, { claimedBy: CLAIMED_BY })
}

/**
 * 认领/校验：底座缺席 / 无会话 / 存储异常 → { ok:true, skipped:true }；已固化别种 → 抛 SESSION_MODE_LOCKED。
 * @param {string} sessionId
 * @param {string} [kind]
 * @param {object|(() => object|null)|null} getWorkStore
 */
export function assertSessionMode(sessionId, kind = DEFAULT_KIND, getWorkStore) {
  return standardAssertSessionMode(sessionId, kind, rspRegistry(getWorkStore))
}

/**
 * 工具写闸：read 不包，非 read 执行前按 exec 认领本会话为 rsp；没有 exec 不认领。
 * @param {object} registry
 * @param {{ getWorkStore: object|(() => object|null), kind?: string }} [options]
 */
export function bindToolsToSessionMode(registry, { getWorkStore, kind = DEFAULT_KIND } = {}) {
  return standardBindToolsToSessionMode(registry, {
    kind,
    modeRegistry: rspRegistry(getWorkStore),
    currentSession: (exec) => sessionFromExec(exec),
  })
}
