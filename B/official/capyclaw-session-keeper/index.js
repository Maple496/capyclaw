/*
 * @capyclaw/session-keeper 宿主半：空操作。
 *
 * 纯客户端包（会话保活/心跳服务），没有 HTTP 路由、没有模型面。宿主半存在的唯一
 * 理由是让 cordis 有一个 Loader entry，从而把浏览器半（client/client.js，
 * id '@capyclaw/session-keeper'）送进模块图。真正的实现全在浏览器半：
 *   - inject ['sessions', 'uiSession']，经 ctx.provide('sessionKeeper', ...) 暴露唯一接口；
 *   - 对内只做受管会话的 retain 保活、周期心跳判活与 auto 归位收掉，不含任何 UI。
 */
export const name = 'session-keeper'
export const inject = []
export function apply() {}
