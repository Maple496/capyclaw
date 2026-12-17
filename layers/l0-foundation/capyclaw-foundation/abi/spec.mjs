/**
 * 插件描述符：应用插件唯一需要写的东西。
 *
 *   import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'
 *
 *   export const { name, inject, apply } = createPlugin({
 *     name: 'canvas',
 *     requires: ['canvas.runtime@^1'],
 *     implements: [skillProvider({ skill: './skills/canvas' })],
 *   }, import.meta.url)
 *
 * 设计要点：
 * - 构建器在模块加载期就校验 schema，坏描述符不会活到 activate；
 * - 描述符是纯数据 + 函数，不 import 内核、不持有 ctx；
 * - createPlugin 产出的是普通 Cordis 插件形状（name/inject/apply），
 *   装配细节全部收回内核的 mount。
 */
import { ABI_MAJOR, getInterfaceKind } from './kinds.mjs'
import { validateSchema } from './schema.mjs'
import { validateInterface } from './validate.mjs'
import { AbiError, ERROR_CODES, toAbiError } from './errors.mjs'

const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9-]*$/
const CAPABILITY_NAME_RE = /^[a-zA-Z][a-zA-Z0-9]*(?:[.-][a-zA-Z0-9*]+)*$/
const RANGE_RE = /^(?:\^|~|>=|<=|>|<|=)?[0-9x*][0-9A-Za-z.*-]*$/

const KINDS = Object.freeze({
  'skill-provider': 'skill-provider@1',
  'tool-provider': 'tool-provider@1',
  'native-tools': 'native-tools@1',
  'runtime-driver': 'runtime-driver@1',
  'http-router': 'http-router@1',
  'ui-panel': 'ui-panel@1',
  'lifecycle-hook': 'lifecycle-hook@1',
  'host-event': 'host-event@1',
  'client-panel': 'client-panel@1',
  'own-server': 'own-server@1',
  'service-provider': 'service-provider@1',
  workbench: 'workbench@1',
  raw: 'raw@1',
})

/**
 * 校验并冻结一个接口描述符。
 * @param {string} kind
 * @param {object} options
 */
export function defineInterface(kind, options) {
  const definition = getInterfaceKind(kind)
  if (!definition) {
    throw new AbiError(ERROR_CODES.E_KIND_UNKNOWN, `未知接口种类 ${kind}`, {
      kind,
      known: Object.keys(KINDS).map((key) => KINDS[key]),
    })
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new AbiError(ERROR_CODES.E_SCHEMA, `${kind} 的描述符必须是对象`, { kind })
  }
  const errors = validateSchema(options, definition.schema)
  definition.extra?.(options, errors)
  if (errors.length) {
    throw new AbiError(ERROR_CODES.E_SCHEMA, `${kind} 描述符非法：${errors.join('；')}`, { kind, errors })
  }
  return Object.freeze({ kind, ...options })
}

/* ------------------------------------------------------------------------- */
/* 六个接口构建器 + 逃生舱                                                     */
/* ------------------------------------------------------------------------- */

export const skillProvider = (options) => defineInterface(KINDS['skill-provider'], options)
export const toolProvider = (options) => defineInterface(KINDS['tool-provider'], options)
export const nativeTools = (options) => defineInterface(KINDS['native-tools'], options)
export const runtimeDriver = (options) => defineInterface(KINDS['runtime-driver'], options)
export const httpRouter = (options) => defineInterface(KINDS['http-router'], options)
export const uiPanel = (options) => defineInterface(KINDS['ui-panel'], options)
export const lifecycleHook = (options) => defineInterface(KINDS['lifecycle-hook'], options)
export const hostEvent = (options) => defineInterface(KINDS['host-event'], options)
export const clientPanel = (options) => defineInterface(KINDS['client-panel'], options)
export const ownServer = (options) => defineInterface(KINDS['own-server'], options)
export const serviceProvider = (options) => defineInterface(KINDS['service-provider'], options)
/**
 * 工作台宿主：把多面装配声明成一条标准接口，装配由内核适配器完成。
 *
 * 与 raw@1 的区别：setup 只拿 config 与宿主服务包（host），不拿原生 ctx；
 * 工具面/描述符面/自检/表面握手/活动台账由适配器经 ctx.os.workbench 统一装配，
 * 因此工作台可以是标准 ABI 插件，而不是逃生舱。
 */
export const workbench = (options) => defineInterface(KINDS.workbench, options)

/**
 * 驱动层统一入口：基建插件用 defineDriver 声明「我提供哪个 ctx 服务」。
 *
 * 与 createPlugin 的关键区别：不 inject os。驱动必须能在 foundation 之前/之后
 * 独立激活，否则 foundation 的 os.net/os.tools/os.proc 会失去服务来源。
 * apply 仍拿到原生 Cordis ctx，因为提供 ctx.provide 是驱动层的职责。
 */
export function defineDriver(options = {}) {
  const { name, service, inject = [], apply } = options
  if (!PLUGIN_NAME_RE.test(String(name || ''))) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, `driver 名必须是 kebab-case：${name}`, { name })
  }
  if (typeof service !== 'string' || !service.trim()) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, 'driver.service 必须是非空字符串', { name, service })
  }
  if (!Array.isArray(inject) || inject.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, 'driver.inject 必须是非空字符串数组', { name })
  }
  if (typeof apply !== 'function') {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, 'driver.apply 必须是函数', { name, service })
  }
  return Object.freeze({
    name,
    inject: Object.freeze([...inject]),
    apply,
    driver: Object.freeze({ service }),
  })
}

/** 逃生舱：必须同时导出 apply，且不得与其他接口混用。 */
export const rawPlugin = (apply) => defineInterface(KINDS.raw, { apply })

/* ------------------------------------------------------------------------- */
/* 插件定义                                                                    */
/* ------------------------------------------------------------------------- */

function parseCapability(entry, field) {
  if (typeof entry !== 'string' || !entry.trim()) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, `${field} 的每一项必须是非空字符串`, { entry })
  }
  const at = entry.lastIndexOf('@')
  if (at <= 0 || at === entry.length - 1) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, `${field} 项 "${entry}" 必须写成 name@range`, { entry })
  }
  const name = entry.slice(0, at)
  const range = entry.slice(at + 1)
  if (!CAPABILITY_NAME_RE.test(name)) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, `${field} 项 "${entry}" 的能力名非法`, { entry, name })
  }
  if (!RANGE_RE.test(range)) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, `${field} 项 "${entry}" 的版本范围非法`, { entry, range })
  }
  return Object.freeze({ name, range, raw: entry })
}

/**
 * @param {{
 *   name: string,
 *   apiVersion?: number,
 *   description?: string,
 *   requires?: string[],
 *   provides?: string[],
 *   implements: object[]
 * }} options
 */
export function definePlugin(options = {}) {
  const {
    name, apiVersion = ABI_MAJOR, description, requires = [], provides = [], inject = [], implements: impls,
  } = options

  if (!PLUGIN_NAME_RE.test(String(name || ''))) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, `插件名必须是 kebab-case：${name}`, { name })
  }
  if (!Number.isInteger(apiVersion) || apiVersion !== ABI_MAJOR) {
    throw new AbiError(ERROR_CODES.E_ABI_MISMATCH,
      `插件声明 ABI v${apiVersion}，内核只支持 v${ABI_MAJOR}`, { name, apiVersion, supported: ABI_MAJOR })
  }
  if (!Array.isArray(impls) || impls.length === 0) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, '插件必须实现至少一个接口', { name })
  }
  if (description !== undefined && typeof description !== 'string') {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, 'description 必须是字符串', { name })
  }
  /* 附加 Cordis inject 只给 raw@1 逃生舱使用：它需要保留原插件的宿主服务依赖。
   * 普通描述符不接受这个字段，避免把宿主服务名泄漏进应用 ABI。 */
  if (!Array.isArray(inject) || inject.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, 'inject 必须是非空字符串数组', { name })
  }
  if (inject.length && !impls?.some((impl) => impl?.kind === 'raw@1')) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, '只有 raw@1 插件可以声明额外 inject', { name })
  }

  for (const impl of impls) {
    if (!impl || typeof impl !== 'object' || typeof impl.kind !== 'string') {
      throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, 'implements 的每一项必须是 define* 产出的描述符', { name })
    }
    const { definition, errors } = validateInterface(impl)
    if (!definition) {
      throw new AbiError(ERROR_CODES.E_KIND_UNKNOWN, `未知接口种类 ${impl.kind}`, { name, kind: impl.kind })
    }
    if (errors.length) {
      throw new AbiError(ERROR_CODES.E_SCHEMA, `${impl.kind} 描述符非法：${errors.join('；')}`, {
        name, kind: impl.kind, errors,
      })
    }
  }

  if (impls.some((impl) => getInterfaceKind(impl.kind)?.exclusive) && impls.length > 1) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, 'raw@1 不得与其他接口混用', { name })
  }

  const requiresEntries = requires.map((entry) => parseCapability(entry, 'requires'))
  const providesEntries = provides.map((entry) => parseCapability(entry, 'provides'))
  for (const entry of providesEntries) {
    /* 白名单而非黑名单：provides 必须是完整 x.y.z（可带 prerelease）。旧实现只拒
     * ^~<>= 前缀，'1.x' / '1.*' / 裸 '1' 漏网被当成版本发布，消费方 parseVersion
     * 解析不了 → satisfies 恒 false，能力永远「不可用」。 */
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(entry.range)) {
      throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE,
        `provides 必须写精确版本（x.y.z），不能写范围：${entry.raw}`, { entry: entry.raw })
    }
  }

  return Object.freeze({
    kind: 'plugin',
    name,
    apiVersion,
    description,
    requires: Object.freeze(requiresEntries),
    provides: Object.freeze(providesEntries),
    inject: Object.freeze([...inject]),
    implements: Object.freeze([...impls]),
  })
}

/* ------------------------------------------------------------------------- */
/* Cordis 接缝                                                                 */
/* ------------------------------------------------------------------------- */

/* 能力就绪的有界等待：宿主服务（webServer 等 Cordis Service）晚于插件行 provide 时，
 * mount 期的 requires 检查会误判「能力不可用」。Cordis 的 inject 是唯一原生门控，但
 * 标准插件不暴露宿主服务名（inject 只给 raw@1），所以内核在 mount 前短暂等待能力出现：
 * 最多 8s（250ms 粒度）；超时仍缺失则交给 mount 抛标准 E_CAP_MISSING。 */
const CAPABILITY_WAIT_TIMEOUT_MS = 8000
const CAPABILITY_WAIT_INTERVAL_MS = 250

function missingCapabilities(os, requires) {
  if (!Array.isArray(requires) || requires.length === 0) return []
  const caps = os?.caps
  if (!caps || typeof caps.version !== 'function') return []
  return requires.filter((entry) => !caps.version(entry.name))
}

function waitForCapabilities(os, requires, isCancelled = null) {
  if (missingCapabilities(os, requires).length === 0) return null
  const deadline = Date.now() + CAPABILITY_WAIT_TIMEOUT_MS
  return new Promise((resolve) => {
    const tick = () => {
      if (isCancelled?.() || missingCapabilities(os, requires).length === 0 || Date.now() >= deadline) {
        resolve()
        return
      }
      const timer = setTimeout(tick, CAPABILITY_WAIT_INTERVAL_MS)
      timer.unref?.()
    }
    const timer = setTimeout(tick, CAPABILITY_WAIT_INTERVAL_MS)
    timer.unref?.()
  })
}

/**
 * 把插件定义编译成普通 Cordis 插件：{ name, inject, apply }。
 *
 * apply 的返回值是 disposer（与仓内既有插件一致），内核在卸载时调用；能力未就绪时
 * 返回 Promise<disposer>（Cordis 支持异步 apply），最多等 8s。
 *
 * @param {object} definition definePlugin 的结果，或直接传 definePlugin 的入参
 * @param {string} baseUrl 插件入口的 import.meta.url，用于解析相对路径
 */
export function createPlugin(definition, baseUrl) {
  const spec = definition?.kind === 'plugin' ? definition : definePlugin(definition)

  function mount(ctx, config, os) {
    const handle = os.mount(spec, config, { baseUrl, ctx })
    const dispose = () => handle.dispose()
    // Cordis 只认 ctx.effect 登记的 disposer，apply 的返回值并不可靠：
    // 不显式登记的话，关掉插件再启用时旧记录还占着 name，会撞 E_DUP_PLUGIN。
    if (typeof ctx?.effect === 'function') ctx.effect(() => () => { void dispose() })
    return dispose
  }

  function apply(ctx, config = {}) {
    const os = ctx?.os
    if (!os || typeof os.mount !== 'function') {
      throw new AbiError(ERROR_CODES.E_KERNEL_MISSING,
        'ctx.os 不可用：请先安装并启用 @capyclaw/core（公共基建唯一声明者），它会连同 @capyclaw/foundation 一起挂上 os 内核', { plugin: spec.name })
    }
    if (!baseUrl) {
      throw new AbiError(ERROR_CODES.E_BASE_URL_MISSING,
        'createPlugin 需要第二参数 baseUrl（传 import.meta.url）', { plugin: spec.name })
    }
    /* 等待能力期间插件/内核可能已被卸载：监听 dispose 取消等待，绝不在卸载后再 mount。 */
    let cancelled = false
    let offDispose = null
    try {
      if (typeof ctx?.on === 'function') offDispose = ctx.on('dispose', () => { cancelled = true })
    } catch { /* 非 Cordis ctx：无取消钩子，退化为仅 unref 定时器 */ }
    const releaseDisposeHook = () => {
      if (typeof offDispose === 'function') { try { offDispose() } catch { /* 忽略 */ } }
      offDispose = null
    }
    const waiting = waitForCapabilities(os, spec.requires, () => cancelled)
    if (!waiting) {
      releaseDisposeHook()
      return mount(ctx, config, os)
    }
    return waiting.then(() => {
      releaseDisposeHook()
      if (cancelled) return undefined
      return mount(ctx, config, os)
    })
  }

  return Object.freeze({
    name: spec.name,
    inject: Object.freeze(['os', ...spec.inject.filter((service) => service !== 'os')]),
    apply,
    spec,
  })
}

export { toAbiError }
