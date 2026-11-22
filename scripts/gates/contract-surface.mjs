/**
 * 契约面投影与基线 diff：MCP 线「无未评审漂移」的机械闸。
 *
 * 契约快照（contract/<id>-contract.json）由构建每次从 registry 重新生成，
 * 「自己对自己」永远一致；要捕获同 major 内的工具改名 / 参数 / 文案漂移，
 * 必须对一份**已提交的基线**（scripts/gates/contract-baseline/<id>.json）对账。
 *
 * 面（surface）剥离易变字段：packageVersion（每次发版都变）、contractVersion
 * （版本号本身由版本政策管，major 对账另有闸）；toolCount 是 tools 的派生量，也不入面。
 * 剩下的是 agent 可见的工具面：tools(name/kind/since/capability/description/inputSchema)
 * + features + capabilities。纯版本 bump 不触发基线更新；工具面变了就必须评审。
 *
 * 有意的契约变更：评审后跑 `npm run contract:baseline` 重新生成基线并提交——
 * 基线文件的 git diff 就是评审材料。
 */

/** 递归键排序序列化：JSON Schema 的键序无语义，不算漂移。 */
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  }
  return JSON.stringify(value) ?? 'null'
}

/** 契约 → 稳定面（剥 packageVersion / contractVersion / toolCount）。 */
export function contractSurface(contract) {
  return {
    tools: (contract.tools || []).map((t) => ({
      name: t.name,
      kind: t.kind,
      since: t.since,
      capability: t.capability,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
    features: contract.features || [],
    capabilities: contract.capabilities || [],
  }
}

/** 基线 vs 当前面的漂移清单（人类可读，供闸输出）。空数组 = 无漂移。 */
export function diffSurface(baseline, current) {
  const drifts = []
  const bTools = new Map((baseline.tools || []).map((t) => [t.name, t]))
  const cTools = new Map((current.tools || []).map((t) => [t.name, t]))
  const names = [...new Set([...bTools.keys(), ...cTools.keys()])].sort()
  for (const name of names) {
    if (!bTools.has(name)) { drifts.push(`+ 新增工具 ${name}`); continue }
    if (!cTools.has(name)) { drifts.push(`- 移除工具 ${name}`); continue }
    const b = bTools.get(name)
    const c = cTools.get(name)
    for (const field of ['kind', 'since', 'capability', 'description', 'inputSchema']) {
      if (canonical(b[field]) !== canonical(c[field])) drifts.push(`~ 工具 ${name}：${field} 变化`)
    }
  }
  if (canonical(baseline.features) !== canonical(current.features)) drifts.push('~ features 变化')
  if (canonical(baseline.capabilities) !== canonical(current.capabilities)) drifts.push('~ capabilities 变化')
  return drifts
}
