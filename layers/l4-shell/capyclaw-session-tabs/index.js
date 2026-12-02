/*
 * @capyclaw/session-tabs 宿主半：空操作。
 *
 * 纯客户端包（浏览器式会话标签条），没有 HTTP 路由、没有模型面。宿主半存在的唯一
 * 理由是让 cordis 有一个 Loader entry，从而把浏览器半（client/client.js，
 * id '@capyclaw/session-tabs'）送进模块图。真正的实现全在浏览器半：
 *   - 经 ctx.captionExtra 挂载锚把标签条 createRoot 进 caption-map 预留栏位；
 *   - 只经 ctx.sessionKeeper 消费受管会话状态（保活/心跳在 keeper）；
 *   - 经 ctx.uiWorkspace.openSession/startSession 切换/新建会话，经
 *     ctx.sessions.using(...).binding.session.cancel() 停止运行中会话；
 *   - 点击乐观高亮；主区零附加图层（v0.3，无 window-kit 依赖）。
 */
export const name = 'session-tabs'
export const inject = []
export function apply() {}
