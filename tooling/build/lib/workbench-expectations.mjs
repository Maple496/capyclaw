/**
 * 工作台一致性（闸 + 正式测试）对每个 app 的**显式**期望——逐 app 的差异只能写在这里，
 * 不许散落成特判，更不许为了「暂时红了」而放宽。闸（tooling/build/check-workbench-conformance.mjs）
 * 与测试（scripts/test/workbench-conformance.test.mjs）都只读这一份。
 *
 * 标准本身（七面都齐）对所有 app 一样：routes / native / routing / http / mcp / descriptors / release，
 * 见 tooling/build/lib/workbench-probe.mjs 的 probeWorkbench。没写在这里的 app = 完全按标准。
 *
 * 允许的键（其余键直接报错，见 assertExpectTable）：
 *   services    (ctx: { app, hostDir, profileDir }) => object   该 app 挂载时需要的额外宿主服务（假宿主缺的能力）；在探针内调用
 *   tools       'none' | number | 'any'       期望的原生工具数；没写 = 'any'（至少 1 个）
 *   mcp         false                          该 app 不提供 MCP 面——必须写理由注释
 *   skipReason  string                         只允许「在假宿主下物理上起不来」，且必须写明缺哪个真实宿主能力
 * 工具数的默认来源是声明：capyclaw.app.json 的 hasTools:false ⇒ 'none'（tooling/build/apps.mjs 的 app.hasTools），
 * 工具数为 'none' 时路由卡面与 MCP 面自动判为不适用。
 *
 * 现状（2026-12-09 由探针实测，命令：node tooling/build/check-workbench-conformance.mjs）：
 *   rsp / mail / unkernel / ppt / canvas / browser / demo 七个 app 七面全齐，基础假宿主（toolHost /
 *   serviceHost / webServer / tools / profileContext，见 createFakeDsh）就够，不需要 services；
 *   零工具工作台靠声明 hasTools:false 通过（0 工具，路由卡与 MCP 面不适用；wall 退役后已无实例）
 *   ——所以表目前是空的。
 *   capyclaw 表面入口是 own-server，不是 workbench ⇒ 结构上不适用（locateWorkbenchEntry 判定），不是 skip。
 * 哪个 app 以后在假宿主下起不来，先判断是 app 的真实缺陷（回传，不在这里放宽）还是缺宿主能力
 * （写 services 或 skipReason，并写明缺什么）。
 */

/** @type {Record<string, { services?: Function, tools?: 'none'|number|'any', mcp?: boolean, skipReason?: string }>} */
export const WORKBENCH_EXPECTATIONS = Object.freeze({})

export const EXPECT_KEYS = Object.freeze(['services', 'tools', 'mcp', 'skipReason'])

/** 合并声明与显式期望：显式 > 声明（hasTools）> 标准（'any'）。 */
export function expectFor(appId, overrides, app = null) {
  const declared = WORKBENCH_EXPECTATIONS[appId] || {}
  const hasTools = app ? app.hasTools !== false : true
  const tools = overrides?.tools ?? declared.tools ?? (hasTools ? 'any' : 'none')
  const mcp = overrides?.mcp ?? declared.mcp ?? true
  return { tools, mcp }
}
