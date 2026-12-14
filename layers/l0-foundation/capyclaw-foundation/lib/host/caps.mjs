/**
 * 宿主能力表：内核承诺给应用插件的 os.* 能力。
 *
 * BASE 是内核自身就能提供的；其余取决于宿主实际接入了哪些服务。
 * 这里是唯一允许出现宿主服务名（skills / serviceHost / toolHost / serviceBroker /
 * editorHost）的地方——它们属于 dsh 适配层，不属于 ABI。
 */
import { getService } from '../ctx-service.mjs'
import { HOST_SERVICE_CONTRACT } from './contract.mjs'

export const BASE_CAPABILITIES = Object.freeze({
  'os.events': '1.0.0',
  'os.log': '1.0.0',
  'os.caps': '1.0.0',
  /* 进程执行端口：内核自己实现（不需要宿主服务），应用起一次性子进程的唯一入口。 */
  'os.exec': '1.0.0',
  /* 工作台「面」装配端口：内核自己实现，宿主服务经 host.workbench() 现查。 */
  'os.workbench': '1.0.0',
})

/** dsh 宿主：按 ctx 里实际存在的服务生成能力表。 */
export function detectDshCapabilities(ctx) {
  const capabilities = { ...BASE_CAPABILITIES }
  const hasMethods = (service, ...methods) => methods.every((method) => typeof service?.[method] === 'function')
  if (hasMethods(getService(ctx, 'skills'), 'registerProvider')) capabilities['os.skills'] = '1.0.0'
  const serviceHost = getService(ctx, 'serviceHost')
  if (hasMethods(serviceHost, 'createSharedHost', 'createApp')) capabilities['os.net'] = '1.0.0'
  // 宿主网页端口本身（dsh 的 ctx.webServer）。有它就不该再另起端口。
  if (hasMethods(getService(ctx, 'webServer'), 'register')) capabilities['os.web'] = '1.0.0'
  if (hasMethods(getService(ctx, 'toolHost'), 'registerWithDsh')
    && hasMethods(getService(ctx, 'tools'), 'register')) capabilities['os.tools'] = '1.0.0'
  // DSH 原生工具面（ctx.tools.register）与 os.tools（MCP/工具面注册表）是两件事：
  // file_* 这类进程内工具走这里，对外声明的 capability 名是 os.native-tools。
  if (hasMethods(getService(ctx, 'tools'), 'register')) capabilities['os.native-tools'] = '1.0.0'
  if (hasMethods(getService(ctx, 'serviceBroker'), 'start', 'stop')) capabilities['os.proc'] = '1.0.0'
  if (capabilities['os.net'] && hasMethods(getService(ctx, 'editorHost'), 'createEditorHost')) capabilities['os.ui'] = '1.0.0'
  if (hasMethods(getService(ctx, 'pluginManager'), ...HOST_SERVICE_CONTRACT['os.plugins'][1])) {
    capabilities['os.plugins'] = '1.0.0'
  }
  if (hasMethods(getService(ctx, 'assets'), 'put', 'get')) capabilities['os.assets'] = '1.0.0'
  // 共享文件通道（file-center）是跨插件交接产物的唯一总线：应用用 os.caps.has('os.files')
  // 判断能否直接吃 @file/<id>，不再 safeGet(ctx,'fileCenter') 裸摸后各自再造一套落盘标准。
  if (hasMethods(getService(ctx, 'fileCenter'), 'put', 'get', 'materialize')) capabilities['os.files'] = '1.0.0'
  // 会话/工作区状态端口（可选）：至少能列出会话才宣告；agentStatus/listWorkspaces/attachSession
  // 各自在 Host 适配器里按服务存在性降级（会话列表是本端口的主用途）。
  if (hasMethods(getService(ctx, 'sessionQuery'), 'listSessions')
    || hasMethods(getService(ctx, 'sessions'), 'list')) capabilities['os.sessions'] = '1.0.0'
  // HUD 这类宿主形态插件的两个最小只读输入：profile 目录与已挂载工作台描述符。
  // 探测形状与 Host 契约逐项对齐（dir 字段 / listSurfaces 方法），缺席即不宣告。
  const profileContext = getService(ctx, 'profileContext')
  if (profileContext && 'dir' in profileContext) capabilities['os.profile'] = '1.0.0'
  if (hasMethods(getService(ctx, 'toolHost'), 'listSurfaces')) capabilities['os.surfaces'] = '1.0.0'
  return capabilities
}
