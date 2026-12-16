/** Executable Host v1 boundary; validation never registers, listens or starts resources. */
import { parseVersion } from '../../abi/version.mjs'
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

const ACCESSORS = ['capabilities', 'log', 'skills', 'tools', 'http', 'proc', 'ui']
/** Host v1 能力→[访问器, 必需方法] 契约。导出为单一真源：内核门面与能力探测都引用它，
 *  不再各自硬编码 os.plugins 的 dsh 方法名（listBundles/setPluginEnabled…）。 */
export const HOST_SERVICE_CONTRACT = {
  'os.skills': ['skills', ['registerProvider']],
  'os.tools': ['tools', ['register']],
  'os.net': ['http', ['createApp', 'createSharedHost']],
  'os.web': ['web', ['register']],
  'os.proc': ['proc', ['start', 'stop']],
  'os.ui': ['ui', ['createEditorHost']],
  'os.plugins': ['plugins', ['listBundles', 'listPlugins', 'setBundleEnabled', 'setPluginEnabled']],
  'os.assets': ['assets', ['put', 'get']],
  // 跨插件协同通道：产物交接只认 file-center 的 @file/<id>，不认各套件自建的落盘目录。
  'os.files': ['files', ['put', 'get', 'materialize']],
  // 会话/工作区状态端口：顶栏标签真源这类宿主形态插件需要读「哪些会话在跑、归属哪个工作区」。
  // 只暴露归一化后的纯数据 + 一个工作区归属补登记动作，不泄漏 DSH 的 sessionController/settings。
  'os.sessions': ['sessions', ['listSessions', 'agentStatus', 'listWorkspaces', 'attachSession']],
  // profile 目录（只读）：桌面宿主的 env 不带 DSH_PROFILE，宿主形态插件要读 profile 的
  // 注册表与台账只能靠 profileContext.dir；这里只交出一个目录字符串，不泄漏其余字段。
  'os.profile': ['profile', ['dir']],
  // 已挂载工作台描述符（只读投影）：主区 HUD 要把「此刻活着的工作台」并进 surfaces。
  // 注册/卸载仍走 tool-host 自己的入口，这里只读，不构成第二份工作台真源。
  'os.surfaces': ['surfaces', ['list']],
}

function invalid(path, expectation) {
  /* 归一成 AbiError（稳定 code + detail），不再让裸 TypeError 穿透 mount/report。
   * message 保留 path+expectation 原文，既有按文案断言的测试不受影响。 */
  throw new AbiError(ERROR_CODES.E_KERNEL_MISSING, `Host v1 contract: ${path} ${expectation}`, { contract: 'host-v1', path, expectation })
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function version(value, path) {
  // Use the same version vocabulary as ABI capability matching, but require a
  // complete version rather than accepting ranges or abbreviated declarations.
  const parsed = parseVersion(value)
  if (!parsed || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value)) {
    invalid(path, 'must be a version such as 1.0.0 (not a range)')
  }
  return parsed
}

/**
 * Validate a live capability snapshot and its advertised service methods.
 * Returns host unchanged; throws AbiError (E_KERNEL_MISSING) with the failing path. All accessors
 * are synchronous, side-effect-free lookups. Unadvertised optional services are
 * not probed, so late service injection remains possible. Call at construction
 * and before consuming a fresh capabilities() snapshot, not just once at boot.
 * Resource-return values/disposers are checked by the shared behavior suite.
 */
export function assertHostContract(host) {
  if (!record(host)) invalid('host', 'must be an object')
  if (typeof host.kind !== 'string' || !host.kind.trim()) invalid('host.kind', 'must be a non-empty string')
  if (version(host.version, 'host.version')[0] !== 1) invalid('host.version', 'must be compatible with major version 1')
  for (const method of ACCESSORS) {
    if (typeof host[method] !== 'function') invalid(`host.${method}`, 'must be a function')
  }

  const capabilities = host.capabilities()
  if (!record(capabilities) || typeof capabilities.then === 'function') {
    invalid('host.capabilities()', 'must synchronously return a capability map')
  }
  for (const [name, value] of Object.entries(capabilities)) {
    if (!/^os\.[A-Za-z][A-Za-z0-9_.-]*$/.test(name)) invalid(`capabilities[${JSON.stringify(name)}]`, 'must have an os.* name')
    version(value, `capabilities[${JSON.stringify(name)}]`)
  }
  if (Object.hasOwn(capabilities, 'os.ui') && !Object.hasOwn(capabilities, 'os.net')) {
    invalid('capabilities.os.ui', 'requires os.net and its HTTP service')
  }

  const logger = host.log()
  if (logger != null) {
    for (const method of ['debug', 'info', 'warn', 'error']) {
      if (typeof logger[method] !== 'function') invalid(`host.log().${method}`, 'must be a function')
    }
  }
  for (const [capability, [accessor, methods]] of Object.entries(HOST_SERVICE_CONTRACT)) {
    if (!Object.hasOwn(capabilities, capability)) continue
    if (typeof host[accessor] !== 'function') {
      invalid(`host.${accessor}`, `must be a function when advertising ${capability}`)
    }
    const service = host[accessor]()
    if (!record(service) || typeof service.then === 'function') {
      invalid(`host.${accessor}()`, `must synchronously return a service when advertising ${capability}`)
    }
    for (const method of methods) {
      if (typeof service[method] !== 'function') invalid(`host.${accessor}().${method}`, `must be a function when advertising ${capability}`)
    }
  }
  return host
}
