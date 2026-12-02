/**
 * @capyclaw/chat-slot · 宿主半
 *
 * 不占服务、不注册工具、不实现任何 ABI 接口。全部页面逻辑在浏览器半
 * （client/client.js，单文件，不再拆包内分块），由 dsh.client 装载。
 *
 * 与 @capyclaw/session-tabs、@capyclaw/session-keeper 同一种形状：直接导出
 * Cordis 插件的裸形状（name / inject / apply），不经 createPlugin——
 * createPlugin 要求至少实现一个 ABI 接口，而本包在宿主侧确实什么都不提供。
 *
 * package.json 仍声明 @capyclaw/foundation 依赖：发布校验（plugin-source/1）
 * 要求每个插件依赖 foundation 或 plugin-kit，同形状的 session-tabs / session-keeper
 * 也是这么做的；本文件并不 import 它。
 *
 * 幂等：宿主可能挂载两次（bundle 安装即时挂一次 + patch 落盘后再应用一次），
 * 对无状态插件第二份实例没有意义，直接空操作即可。
 */

export const name = 'chat-slot'
export const inject = []
export const apply = function apply() {
  /* 无宿主侧动作：页面半由 dsh.client 装载。 */
  return function dispose() {}
}