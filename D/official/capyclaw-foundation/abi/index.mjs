/** 接口 ABI 的唯一入口：应用插件只需要 import 这个模块。 */
export { ABI_MAJOR, INTERFACE_KINDS, INTERFACE_KIND_NAMES, getInterfaceKind } from './kinds.mjs'
export {
  defineInterface,
  definePlugin,
  createPlugin,
  skillProvider,
  toolProvider,
  runtimeDriver,
  httpRouter,
  uiPanel,
  lifecycleHook,
  hostEvent,
  clientPanel,
  ownServer,
  serviceProvider,
  defineDriver,
  rawPlugin,
} from './spec.mjs'
export { createLoader } from './loader.mjs'
export {
  BRIDGE_CAPABILITY,
  BRIDGE_INFO_FIELD,
  BRIDGE_PROTOCOL_VERSION,
  DOC_MODEL_CAPABILITY,
  DOC_MODEL_VERSION,
  assertBridgeRuntime,
  bridgeCapabilities,
  bridgeConsumerRequirements,
  declareBridge,
} from './bridge.mjs'
export { validateInterface } from './validate.mjs'
export { AbiError, ERROR_CODES, isAbiError, toAbiError } from './errors.mjs'
export { validateSchema } from './schema.mjs'
export { parseVersion, compareVersions, satisfies } from './version.mjs'
