/*
 * @capyclaw/window-kit 宿主半：空操作。
 *
 * 本包是纯客户端模块底座（几何算式 + dsh DOM 探针），没有 HTTP 路由、没有模型面。
 * 宿主半存在的唯一理由是让 cordis 有一个 Loader entry，从而把浏览器半
 * （client/client.js，id '@capyclaw/window-kit'）送进模块图，供 portal-hud / chat-slot
 * 通过 dsh.client.external + require 取用。真正的实现全在浏览器半。
 */
export const name = 'window-kit'
export const inject = []
export function apply() {}