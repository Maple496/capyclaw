/**
 * @capyclaw/delegation-channel 宿主半：把「子代理委派通道」挂进 Harness 模块图。
 *
 * 这个包没有 HTTP 路由、没有浏览器半、没有 UI，只做三件事（策略与文案在
 * lib/channel.mjs，纯函数可单测；本文件只负责接线与生命周期）：
 *
 *   1) 系统提示段 `capyclaw:delegation-channel`（order 910，独立于 mode-gate 的
 *      `capyclaw:session-mode-lock`）：
 *        · 锁定会话 → 出口政策（需要别的领域就派 subagent，附三条红线）；
 *        · 子代理会话 → 子代理契约（不代写父工作台、不做需确认动作、只回传产物），
 *          **父会话锁没锁都给**——这几条红线与锁无关；
 *        · 其余（未锁定的顶层会话）→ 委派纪律短版（交接单 / @file 交接 / 两段式 /
 *          失败判定 / 大扇出用 workflow）。
 *      2026-11-27 取证修正：这里原本「其余 → 空串」，直接后果是 888 个会话里只有 2 个拿到过
 *      委派契约，而绝大多数派发发生在未锁定会话里（89 次派发只有 1 次写【领域】、1 次提 @file）。
 *      能力分配那半（【领域】声明）确实只对锁定会话有意义，但交接纪律不是。**本段永不返回空串。**
 *   2) 全局 toolGuard：子代理调用「父会话锁定领域」的工具 → 硬拒；子代理调用 mode_lock →
 *      硬拒（能力只在派发时由父会话用【领域】声明分配，子代理不得自选/改派）。
 *   3) 两道闸都带引用计数式 disposer，停用插件即完全退出。
 *
 * 依赖的既有服务（全部 optional，任一缺席 → 对应能力自动降级，不阻断激活）：
 *   ctx.os.works                    会话 → 锁（foundation 的宿主门面，work-store 缺席返回 null）
 *   ctx.toolHost.modeGate.domainOf  工具 → 领域（路由卡单一真源；os 尚未暴露 modeGate，
 *                                   故与 suite-kit 一样直接探测 toolHost）
 *   ctx.tools.guard / ctx.systemPrompt.section   两道闸的挂点
 *
 * 配置（cordis 行 config，全部可省）：
 *   enabled: false   整插件停用
 *   guard: false     只给提示、不挂硬闸
 *   prompt: false    只挂硬闸、不改提示
 */
import { createChannel, PROMPT_ORDER, PROMPT_SECTION } from './lib/channel.mjs'
import { getService } from '@capyclaw/foundation/service'
import { sessionState } from '@capyclaw/plugin-kit/store/session-state'

export const name = 'delegation-channel'
export const inject = []

/**
 * 服务读取一律走基石层的唯一解析（ctx.get → reflect.get → store 扫描）。
 * 这里原本自带一份 `reflect.get ?? ctx[key]` 的实现——桌面宿主里反射面对未 inject
 * 的服务会抛，于是 `os`/`tools` 静默读不到，提示段与硬闸一起失效而插件「照常 ready」。
 * 2026-11-27 收口：不要再在本地复制解析逻辑，重复实现闸会拒。
 */

/**
 * 会话状态门面：直接取 plugin-kit 的共享会话状态（模式锁 + 宿主元数据）。
 * 它是模块而不是挂载服务，所以不再有「基础套件没就绪就拿不到锁」的降级窗口。
 */
const workStoreOf = () => sessionState()

export function apply(ctx, config = {}) {
  const {
    enabled = true,
    guard: guardEnabled = true,
    prompt: promptEnabled = true,
    sectionName = PROMPT_SECTION,
    order = PROMPT_ORDER,
  } = config || {}
  if (!enabled) return () => {}

  const channel = createChannel({
    getSessionMode: (sid) => workStoreOf().getSessionMode(sid),
    getDomain: (tool) => {
      const domain = getService(ctx, 'toolHost')?.modeGate?.domainOf?.(tool)
      return domain ? String(domain) : ''
    },
    /* 可用领域名一律问 modeGate.knownKinds（路由卡单一真源），本插件不维护第二份白名单。 */
    getKinds: () => {
      const kinds = getService(ctx, 'toolHost')?.modeGate?.knownKinds?.()
      return Array.isArray(kinds) ? kinds : []
    },
  })

  const disposers = []

  function installGuard(tools) {
    if (!guardEnabled) return
    if (!tools || typeof tools.guard !== 'function') return
    try {
      const dispose = tools.guard((execution) => channel.guard(execution))
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch { /* 底座不支持 guard → 只留提示，不阻断激活 */ }
  }

  function installPrompt(systemPrompt) {
    if (!promptEnabled) return
    if (!systemPrompt || typeof systemPrompt.section !== 'function') return
    try {
      const dispose = systemPrompt.section({
        name: sectionName,
        order,
        interpolate: false,
        text: (context) => channel.promptText(context),
      })
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch { /* 底座不支持 section → 只留硬闸，不阻断激活 */ }
  }

  /* 先 best-effort 挂一次；服务若晚于本插件就绪（patch 行顺序不保证），再用
   * ctx.inject 等它就绪后补挂——与 capyclaw tool-host 的加载顺序鲁棒性同构。 */
  const tools = getService(ctx, 'tools')
  if (tools) installGuard(tools)
  else if (typeof ctx?.inject === 'function') {
    try { ctx.inject(['tools'], (child) => installGuard(getService(child, 'tools'))) } catch { /* 忽略 */ }
  }

  const systemPrompt = getService(ctx, 'systemPrompt')
  if (systemPrompt) installPrompt(systemPrompt)
  else if (typeof ctx?.inject === 'function') {
    try { ctx.inject(['systemPrompt'], (child) => installPrompt(getService(child, 'systemPrompt'))) } catch { /* 忽略 */ }
  }

  console.log('[delegation-channel] ready (egress policy + child guard)')
  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* 忽略重复释放 */ }
    }
    disposers.length = 0
  }
}