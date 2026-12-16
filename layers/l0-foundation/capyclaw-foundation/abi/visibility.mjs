/**
 * 表面生命周期（surface lifecycle）的标准声明。
 *
 * 与 bridge.mjs 同层：只放「协议常量 + 声明校验」，不放运行时。
 * 依据 docs/SURFACE-LIFECYCLE-STANDARD.md：
 *   - 宿主（portal-hud + window-kit）是表面可见性的唯一真源，经统一 postMessage
 *     信号通道下发给 iframe；iframe 内 document.hidden 只反映顶层 tab，不能用来
 *     推断「被宿主藏起来」，所以表面可见性必须宿主显式告知。
 *   - 只有渲染面响应可见性；权威/数据面与桥接/仲裁面（租约心跳、apply/ack）
 *     永远在线，与可见性无关。
 *
 * 消费方：
 *   - 宿主侧：@capyclaw/window-kit 的 visibility 驱动器（CJS 自包含叶子，无法
 *     import 本 ESM 模块，内联同名常量，由 parity 测试钉死一致）。
 *   - iframe 侧：@capyclaw/document-workbench/client 的 visibility 订阅器，
 *     以及各编辑器前端（ppt/canvas/browser）。
 *   - 注册面：suite 清单 provides.capabilities 的 <ns>.surfaceLifecycle。
 */

import { AbiError, ERROR_CODES } from './errors.mjs'

/** 表面生命周期契约版本：状态机语义与信号形状的主版本。不兼容变更才升 major。 */
export const SURFACE_LIFECYCLE_VERSION = '1.0.0'

/** 宿主 → iframe 的可见性信号：{ type, state, sid }，targetOrigin 同源。 */
export const VISIBILITY_MESSAGE = 'capyclaw:workbench:visibility'

/** iframe → 宿主 的回执：{ type, state, sid }。detached 由宿主直接卸载，无需回执。 */
export const VISIBILITY_ACK_MESSAGE = 'capyclaw:workbench:visibility-ack'

/**
 * 就地换会话（2026-12-16）：宿主切会话时给同一扇 iframe 发 { type, sid }，表面不必整页重载。
 * 内核 client/visibility.js 登记即自动应答并派发 window 事件 SESSION_EVENT（detail = { sid, changed }），
 * 所以任何按标准加载该脚本的表面都具备此能力；宿主收到回执即取消兜底硬重载。
 */
export const SESSION_MESSAGE = 'capyclaw:workbench:session'
/** iframe → 宿主 的回执：{ type, sid }。 */
export const SESSION_ACK_MESSAGE = 'capyclaw:workbench:session-ack'
/** 表面侧 window 上的 CustomEvent 名。 */
export const SESSION_EVENT = 'capyclaw:session'
/** 宿主等回执的时限：超时才退回硬重载（重编辑器主线程忙时 600ms 不够，曾造成误重载闪烁）。 */
export const SESSION_ACK_TIMEOUT_MS = 1500

/**
 * 可见性状态（标准 §3）：
 *   foreground 前台可见全速；background 可见非焦点（降速，SHOULD 档）；
 *   hidden 不再绘制（渲染面必须挂起）；detached 久藏卸载（影子编辑器接管）。
 */
export const VISIBILITY_STATES = Object.freeze(['foreground', 'background', 'hidden', 'detached'])

/**
 * 节奏/预算默认值（标准 §3/§4/§5）。运行时经 tuning 单一真源可调；
 * 这里是协议默认，不是各插件私设的第二份。
 *   detachAfterMs          hidden 持续多久才卸载 iframe（编辑器权威型可更长）
 *   visibilityAckTimeoutMs 信号发出后多久没回执算半挂起（宿主可强制重载）
 *   hiddenGraceMs          shown→hidden 的去抖宽限，避免快速切换抖动
 */
export const VISIBILITY_DEFAULTS = Object.freeze({
  detachAfterMs: 120000,
  visibilityAckTimeoutMs: 1500,
  hiddenGraceMs: 250,
})

/** 能力名后缀：与 suite 清单 provides.capabilities 的 <ns>.surfaceLifecycle 对应。 */
export const SURFACE_LIFECYCLE_CAPABILITY_SUFFIX = 'surfaceLifecycle'

const STATE_SET = new Set(VISIBILITY_STATES)

/** 是否合法状态。 */
export function isVisibilityState(value) {
  return typeof value === 'string' && STATE_SET.has(value)
}

/** 归一化：非法/缺省一律退回 foreground（宁可多渲染，不可假挂起）。 */
export function normalizeVisibilityState(value) {
  return isVisibilityState(value) ? value : 'foreground'
}

/** 注册声明 → suite 清单 provides.capabilities（标准 §6）。 */
export function surfaceLifecycleCapability(ns, version = SURFACE_LIFECYCLE_VERSION) {
  if (typeof ns !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(ns)) {
    throw new AbiError(ERROR_CODES.E_SCHEMA, `surfaceLifecycle 命名空间必须是 kebab-case：${ns}`)
  }
  return Object.freeze({ [`${ns}.${SURFACE_LIFECYCLE_CAPABILITY_SUFFIX}`]: version })
}

/**
 * 校验一份表面生命周期声明（注册契约，标准 §6）。
 * 渲染面四钩子必须齐；editor-gated 观察必须声明无头兜底。
 * @param {{ hooks?: string[], headlessObservation?: boolean }} input
 */
export function assertSurfaceLifecycle(input = {}) {
  const required = ['onVisibility', 'suspendRender', 'resumeRender', 'rehydrate']
  const hooks = Array.isArray(input.hooks) ? input.hooks : []
  const issues = []
  for (const hook of required) {
    if (!hooks.includes(hook)) issues.push(`缺少渲染面钩子 ${hook}`)
  }
  if (input.headlessObservation !== true) {
    issues.push('editor-gated 观察必须声明无头兜底（headlessObservation:true）')
  }
  return { ok: issues.length === 0, issues }
}
