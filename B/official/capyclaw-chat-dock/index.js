/*
 * @capyclaw/chat-dock 宿主半：空操作。
 *
 * 本包是纯客户端包（会话副窗），没有 HTTP 路由、没有模型面。宿主半存在的唯一理由
 * 是让 cordis 有一个 Loader entry，从而把浏览器半（client/client.js，
 * id '@capyclaw/chat-dock'）送进模块图。真正的实现全在浏览器半：
 *   - require('@capyclaw/window-kit') 取几何算式与 dsh DOM 探针（唯一底座）；
 *   - 听主区的 capyclaw:stage 事件钉/放副窗，发 capyclaw:dock 事件回报副窗状态；
 *   - 副窗的开/收/高度偏好/画出矩形（NATIVE + NATIVE_KEY）是本包唯一的真源。
 * 与 @capyclaw/portal-hud 彼此不 require、不共享账本，只走两条 window 事件契约。
 */
export const name = 'chat-dock'
export const inject = []
export function apply() {}