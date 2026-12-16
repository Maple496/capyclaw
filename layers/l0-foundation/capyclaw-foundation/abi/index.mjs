/** 接口 ABI 的唯一入口：应用插件只需要 import 这个模块。 */
/* controlMode 词表是单一真源：tool-host 描述符注册表、workbench@1 适配器、构建闸与桥模板都从这里取，
 * 不得再各写一份（2026-12-08 canvas/ppt 描述符整批被拒的根因就是第二份词表 + 默认取 app 名）。 */
export { CONTROL_MODES, DEFAULT_CONTROL_MODE, controlModeHint, isControlMode, resolveControlMode } from './control-mode.mjs'
export { ABI_MAJOR, INTERFACE_KINDS, INTERFACE_KIND_NAMES, getInterfaceKind } from './kinds.mjs'
export {
  defineInterface,
  definePlugin,
  createPlugin,
  skillProvider,
  toolProvider,
  nativeTools,
  runtimeDriver,
  httpRouter,
  uiPanel,
  lifecycleHook,
  hostEvent,
  clientPanel,
  ownServer,
  serviceProvider,
  workbench,
  defineDriver,
  rawPlugin,
} from './spec.mjs'
/* createLoader 是宿主/测试侧装配 API（内核 createKernel 与一致性测试用），虽从 abi 导出，
 * 应用插件不应直接调用——应用只用 createPlugin + 接口 builders（见 plugin-abi.md §二）。 */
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
export {
  SESSION_ACK_MESSAGE,
  SESSION_ACK_TIMEOUT_MS,
  SESSION_EVENT,
  SESSION_MESSAGE,
  SURFACE_LIFECYCLE_VERSION,
  SURFACE_LIFECYCLE_CAPABILITY_SUFFIX,
  VISIBILITY_ACK_MESSAGE,
  VISIBILITY_DEFAULTS,
  VISIBILITY_MESSAGE,
  VISIBILITY_STATES,
  assertSurfaceLifecycle,
  isVisibilityState,
  normalizeVisibilityState,
  surfaceLifecycleCapability,
} from './visibility.mjs'
export { ASSET_URL_PREFIX, ASSET_REF_PREFIX, assetUrl, assetRef } from './assets.mjs'
/* app 清单契约：工作区声明与随包清单共用一份字段定义（构建闸、拼装器、安装侧都从这里取）。 */
export {
  APP_MANIFEST_FILE,
  APP_MANIFEST_SCHEMA_VERSION,
  APP_KINDS,
  APP_DATA_SCOPES,
  APP_DECLARATION_FIELDS,
  APP_RUNTIME_FIELDS,
  normalizeDataDirPath,
  validateAppDeclaration,
  validateRuntimeManifest,
  buildRuntimeManifest,
  dataDirRoot,
} from './app-manifest.mjs'
/* 平台工具登记表：跨领域基础设施工具的名字、owner 与地基归属（单一真源）。 */
export {
  PLATFORM_TOOLS,
  PLATFORM_TOOL_NAMES,
  PLATFORM_SUBSTRATE_NAMES,
  PLATFORM_TOOL_PREFIXES,
  isPlatformToolName,
  isPlatformToolNamespace,
} from './platform-tools.mjs'
export { validateInterface } from './validate.mjs'
export { AbiError, ERROR_CODES, isAbiError, toAbiError } from './errors.mjs'
export { validateSchema } from './schema.mjs'
export { parseVersion, compareVersions, satisfies } from './version.mjs'
