/**
 * 工具选择基准集 —— 用真实历史数据当考卷。
 *
 * 为什么这么做：要证明「工具清单管理更合理、选择准确率提高」，不能拿自己编的例子自说自话。
 * 本机 909 个会话里有 238 个不同领域工具的真实调用记录 —— 每一对「用户说的话 → 实际调用的
 * 工具」都是一道现成的考题。把它变成：
 *   - 常驻面：按历史冷热切出的「真的会进上下文」的子集（对照组 A = 现状 97.9 个全量常驻）
 *   - 目录面：冷工具进 tool_search 索引（实验组 B = 热工具常驻 + 冷工具按需）
 * 然后跑两条策略，比较「一轮命中率」与「两轮命中率」（第一轮给出检索词，第二轮从检索结果里挑）。
 *
 * 关键定义（避免指标作弊）：
 *   - 命中 = 目标工具就是模型选的那个（top-1），或落在它一轮能看到的候选里。
 *   - 一轮命中率不是越高越好 —— 对照组 A 天然 100%，因为它把答案摊在桌上；代价是上下文。
 *     所以两个指标必须一起看：命中率 / 每轮带来的工具定义字节。
 *   - 「两轮」模拟真实对话：第一轮只有常驻面（选错就叫一次 tool_search），第二轮才看到召回结果。
 */

import { crossValidate } from '../src/tool-catalog.mjs'

/**
 * 生成一道题。
 * @param {{query: string, target: string, domain: string}} raw
 * @param {object} catalog
 */
function makeCase(raw, catalog) {
  const entry = catalog.entryOf(raw.target)
  return {
    query: raw.query,
    target: raw.target,
    domain: raw.domain,
    targetBytes: entry ? JSON.stringify(entry).length : 0,
  }
}

/**
 * 跑一条策略。
 * @param {Array<{query: string, target: string, domain: string}>} cases
 * @param {object} catalog 已灌入冷热先验的目录
 * @param {{residentRatio: number, topK: number}} options
 */
export function evaluate(cases, catalog, { topK = 8 } = {}) {
  const resident = new Set(catalog.residentNames())
  const residentBytes = catalog.residentNames()
    .reduce((sum, name) => sum + JSON.stringify(catalog.entryOf(name) || {}).length, 0)
  let residentMisrouted = 0
  let twoRoundHits = 0
  let searchCalls = 0
  let oneRoundColdMisses = 0
  let coldCases = 0
  const missed = []
  for (const one of cases) {
    const isCold = !resident.has(one.target)
    if (!isCold) {
      /* 常驻工具：模型直接在面上选，必中（这就是对照组的意义）。 */
      continue
    }
    coldCases += 1
    /* 第一轮：只有常驻面。目标不在面上 ⇒ 这一轮一定选不到（不是模型的错，是清单的问题）。 */
    oneRoundColdMisses += 1
    searchCalls += 1
    const hits = catalog.search(one.query, { limit: topK, includeResident: true })
    const rank = hits.findIndex((hit) => hit.name === one.target)
    if (rank >= 0) twoRoundHits += 1
    else missed.push({ query: one.query, target: one.target, got: hits.slice(0, 3).map((h) => h.name) })
  }
  void residentMisrouted
  const total = cases.length || 1
  const cold = coldCases || 1
  return {
    total,
    resident: resident.size,
    cold: coldCases,
    residentBytes,
    /* 一轮：常驻命中率 = 常驻工具数 / 总题数（目标在常驻面上的比例） */
    oneRoundAccuracy: +((total - coldCases) / total).toFixed(4),
    /* 两轮：一轮选不到的回退到 tool_search，再看是否召回正确 */
    twoRoundAccuracy: +(((total - coldCases) + twoRoundHits) / total).toFixed(4),
    recallAtK: +(twoRoundHits / cold).toFixed(4),
    searchCalls,
    missed: missed.slice(0, 12),
  }
}

/**
 * 全量评测：把用例按工具名 k 折切分，用训练折的冷热先验去评测试折。
 * 这样「冷工具」的标签不是用同一批调用循环论证出来的。
 * @param {Array<{query: string, target: string, domain: string}>} cases
 * @param {(folds: number) => object} makeCatalog 造一个空目录
 * @param {{folds?: number, topK?: number, minRate?: number, minExposed?: number}} [options]
 */
export function crossValidateCases(cases, makeCatalog, { folds = 5, topK = 8, minRate = 0.2, minExposed = 3 } = {}) {
  const names = [...new Set(cases.map((c) => c.target))].sort()
  return crossValidate(cases, names, (train) => {
    const stats = new Map()
    for (const one of train) {
      const prev = stats.get(one.target) || { exposed: 0, calls: 0 }
      prev.exposed += 1
      prev.calls += 1
      stats.set(one.target, prev)
    }
    /* 每个候选题暴露至少 1 次；没出现在训练折的工具给 0（=样本不足→unknown→常驻）。 */
    for (const name of names) {
      if (!stats.has(name)) stats.set(name, { exposed: 0, calls: 0 })
      else stats.get(name).exposed += 1
    }
    return stats
  }, { folds, topK, minRate, minExposed })
}
