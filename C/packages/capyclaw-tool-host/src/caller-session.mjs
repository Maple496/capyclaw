/**
 * 调用者会话上下文（框架级 ALS）。
 *
 * registerWithDsh 把每个原生工具的执行包进 runWithCallerSession(sid, …)，
 * 于是工具 handler 执行期间（哪怕 handler 只拿到 (args, ctx)、丢了 exec），
 * 框架内部任何一层都能用 currentCallerSession() 取回“是谁在调我”。
 *
 * 用途：会话模式锁在能力发现面（discoverCapabilities）按调用者会话过滤异领域
 * 描述符——conductor_discover 这类 read 工具无需自己接线 exec 即自动受约束。
 *
 * 无会话（HTTP/MCP 管理面、墙聚合视图）时返回 ''，调用方据此降级为不过滤。
 */
import { AsyncLocalStorage } from 'node:async_hooks'

const als = new AsyncLocalStorage()

/** 在指定调用者会话上下文里执行 fn（同步/异步均可，ALS 随 await 传播）。 */
export function runWithCallerSession(sessionId, fn) {
  return als.run(String(sessionId || ''), fn)
}

/** 当前调用者会话 id；不在工具调用上下文里时返回 ''。 */
export function currentCallerSession() {
  return als.getStore() || ''
}
