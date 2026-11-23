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
  if (hasMethods(getService(ctx, 'serviceBroker'), 'start', 'stop')) capabilities['os.proc'] = '1.0.0'
  if (capabilities['os.net'] && hasMethods(getService(ctx, 'editorHost'), 'createEditorHost')) capabilities['os.ui'] = '1.0.0'
  if (hasMethods(getService(ctx, 'pluginManager'), ...HOST_SERVICE_CONTRACT['os.plugins'][1])) {
    capabilities['os.plugins'] = '1.0.0'
  }
  if (hasMethods(getService(ctx, 'assets'), 'put', 'get')) capabilities['os.assets'] = '1.0.0'
  // work-store 是可选持久化层（不在 core 六件内）：探测到才 advertise os.works，
  // 应用用 os.caps.has('os.works') 判断降级，不再 safeGet(ctx, 'workStore') 裸摸。
  if (hasMethods(getService(ctx, 'workStore'), 'backendFor')) capabilities['os.works'] = '1.0.0'
  return capabilities
}
