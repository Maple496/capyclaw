/**
 * 工具目录 —— 领域工具面的按需加载层（默认关闭，config.catalog.enabled 打开）。
 *
 * 为什么需要（2026-11-27/28 实测，909 个会话）：本机平均每个会话带 97.9 个工具、
 * 工具定义 JSON ≈70,978 字节（≈23.7K token），其中 **150 个冷工具占定义 64.9% 却只
 * 拿到 11.0% 的调用**。Anthropic「advanced tool use」实测 50+ 工具定义可吃掉 10–20K
 * token 并拉低选择准确率；反过来削工具面的收益与模型能力强相关（Salvi 预印本：N≤100
 * 时多数模型接近满分；FRITS 两阶段闸：工具受限后端到端反而快至 24%）。
 *
 * 复用 DSH 原生机制，不造第二套：
 *   · `deferLoading: true` 的工具不进 provider 的 tools 声明，直到出现一次 `tool-addition`
 *     （dsh-llm/src/content.ts projectToolUpdates）。
 *   · `tool-addition` 由 dsh-agent-loop/src/agent.ts buildRequest 比对新旧 `request/header`
 *     的工具名集合自动产生 —— 所以「要让某个工具出现」在本进程里就是「注册它」。
 *   · 只对 `toolUpdate: 'addition-only'` 的路由（deepseek-flash）有意义；其它路由 DSH 会把
 *     deferLoading 剥掉、全部立即加载（dsh-llm/src/content.ts 448-451），此处同样退回常驻。
 *
 * 三个关键不变量（每条都有测试钉住）：
 *   1. **只推迟、不丢**：任何被推迟的工具都必须在 `tool_search` 的索引里，且派发层照常执行 ——
 *      它是「晚点加载」，不是「禁用」，与 mode-gate 的 `when`（真禁用）职责分离。
 *   2. **默认全常驻**：没有冷热数据、没有 config、或注册时信息不全 ⇒ 一律常驻。加载层的
 *      唯一失败模式必须是「省不下 token」，绝不能是「工具不见了」。
 *   3. **锁领域优先常驻**：会话锁定了某领域，则该领域工具全部常驻（那是本会话的主战场）。
 *
 * 检索：BM25（k1=1.2, b=0.75）。文档 = 工具名（去下划线+原名，双份）+ 描述 + 参数名/参数描述。
 * 中文不分词，用 CJK 二元组补召回。BM25 而不是 embedding，是因为它确定性、零依赖、
 * 可复现（DEEPSEEK_HARNESS 官方 tool-design 指引：节省上下文只有在不引起更多检索、
 * 重复读取和错误时才值得）。
 */

/** 允许推迟加载的工具名判定默认值：内部工具一个都不推迟。 */
const NEVER_DEFER = new Set(['tool_search'])

/** BM25 参数（与主流实现一致，无需调）。 */
const K1 = 1.2
const B = 0.75

/** 高频英文功能词：不承载工具语义，进索引只会制造假匹配。 */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'from', 'by',
  'is', 'are', 'be', 'as', 'at', 'it', 'its', 'this', 'that', 'these', 'those', 'into',
  'if', 'then', 'than', 'when', 'where', 'which', 'while', 'will', 'can', 'may', 'must',
  'not', 'no', 'you', 'your', 'we', 'our', 'they', 'their',
])

const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g
const WORD = /[a-z0-9]+/g

/**
 * 分词：连续字母数字小写化后切词（`browser_navigate` → browser, navigate），
 * 中文按二元组切（未登录词也能召回）。返回词频表。
 * @param {string} text
 * @returns {Map<string, number>}
 */
export function tokenize(text) {
  const counts = new Map()
  const add = (token, weight = 1) => {
    if (!token) return
    counts.set(token, (counts.get(token) || 0) + weight)
  }
  const source = String(text || '').toLowerCase()
  for (const word of source.match(WORD) || []) {
    if (word.length < 2 && !/^[0-9]+$/.test(word)) continue
    if (STOPWORDS.has(word)) continue
    add(word)
  }
  for (const run of source.match(CJK_RUN) || []) {
    if (run.length === 1) { add(run); continue }
    for (let i = 0; i + 1 < run.length; i++) add(run.slice(i, i + 2))
  }
  return counts
}

/**
 * 把一段 JSON Schema 的**字段名与字段描述**摊平（不含类型关键字）。
 * 只取 name/description 是刻意的：参数类型对「该不该用这个工具」几乎没信号，
 * 而字段名和描述正是模型选工具时会比对的词。
 * @param {unknown} schema
 * @param {string[]} out
 * @param {number} depth
 */
function collectSchemaWords(schema, out, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 6) return
  const node = /** @type {Record<string, any>} */ (schema)
  if (typeof node.description === 'string') out.push(node.description)
  const props = node.properties
  if (props && typeof props === 'object') {
    for (const [key, value] of Object.entries(props)) {
      out.push(key)
      collectSchemaWords(value, out, depth + 1)
    }
  }
  if (node.items) collectSchemaWords(node.items, out, depth + 1)
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    if (Array.isArray(node[key])) for (const branch of node[key]) collectSchemaWords(branch, out, depth + 1)
  }
}

/** 一条工具的可检索文本：名字双写（权重靠词频自然放大）+ 描述 + 参数名与参数描述。 */
export function documentOf(entry) {
  const parts = [entry.name]
  const bare = String(entry.name || '').replace(/^[a-z0-9]+__/i, '')
  if (bare !== entry.name) parts.push(bare)
  parts.push(String(entry.description || ''))
  collectSchemaWords(entry.parameters, parts)
  return parts.filter(Boolean).join(' ')
}

/**
 * 创建工具目录（纯内存、确定性；不含 DSH 依赖，便于单测）。
 * @param {{ neverDefer?: Iterable<string> }} [options]
 */
export function createToolCatalog({ neverDefer } = {}) {
  /** @type {Map<string, {name: string, description: string, parameters: unknown, domain: string}>} */
  const entries = new Map()
  /** 常驻名单：决定哪些工具进 provider 声明。 */
  const resident = new Set()
  const never = new Set([...NEVER_DEFER, ...(neverDefer || [])])
  /** 已构建的倒排索引（entries 变更即失效）。 */
  let index = null
  /** 调用量证据（由使用观察喂进来，也可由历史先验灌入）。 */
  const usage = new Map()

  function invalidate() { index = null }

  /**
   * 登记一个工具。
   * @param {{name: string, description?: string, parameters?: unknown, domain?: string}} entry
   * @param {{resident?: boolean}} [options] resident=true 表示强制常驻（锁领域/热工具/内部工具）
   * @returns {boolean} 该工具当前是否常驻
   */
  function declare(entry, { resident: force = false } = {}) {
    const name = String(entry?.name || '').trim()
    if (!name) return false
    entries.set(name, {
      name,
      description: String(entry.description || ''),
      parameters: entry.parameters,
      domain: String(entry.domain || ''),
    })
    const isResident = force === true || never.has(name)
    if (isResident) resident.add(name)
    else resident.delete(name)
    invalidate()
    return isResident
  }

  /** 撤销登记（工具反注册时调用，避免索引里留下已不存在的名字）。 */
  function forget(name) {
    const key = String(name || '')
    if (!entries.delete(key)) return
    resident.delete(key)
    invalidate()
  }

  /** 某个工具当前是否常驻。 */
  function isResident(name) { return resident.has(String(name || '')) }

  /** 常驻集合（快照）。 */
  function residentNames() { return [...resident].filter((n) => entries.has(n)) }

  /** 冷工具（被推迟的）名字，排序稳定。 */
  function deferredNames() {
    return [...entries.keys()].filter((n) => !resident.has(n)).sort()
  }

  /**
   * 喂调用量证据：某工具在多少个会话的工具面里出现过、被调用了多少次。
   * 用于从历史先验推导冷热（见 hotTools）。
   * @param {string} name
   * @param {{exposed?: number, calls?: number}} stats
   */
  function observe(name, stats = {}) {
    const key = String(name || '')
    if (!key) return
    const prev = usage.get(key) || { exposed: 0, calls: 0 }
    if (Number.isFinite(stats.exposed)) prev.exposed += Math.max(0, stats.exposed)
    if (Number.isFinite(stats.calls)) prev.calls += Math.max(0, stats.calls)
    usage.set(key, prev)
  }

  /**
   * 按「在暴露它的会话里被调用的比例」推导热工具。
   * 分母用 exposed 而不是总调用数：一个只在 3 个会话里露过面的工具被调了 3 次，
   * 比例是 100%，和调了 300 次但露了 900 次的工具同样热——这才是「它该常驻」的意思。
   * @param {number} minRate 比例下限（默认 0.2，即暴露十次至少被用两次）
   * @param {number} [minExposed] 样本太少不给结论（默认 3）
   * @returns {{hot: string[], cold: string[], unknown: string[]}}
   */
  function hotTools(minRate = 0.2, minExposed = 3) {
    const hot = []
    const cold = []
    const unknown = []
    for (const name of [...entries.keys()].sort()) {
      const stats = usage.get(name)
      if (!stats || stats.exposed < minExposed) { unknown.push(name); continue }
      const rate = stats.exposed > 0 ? stats.calls / stats.exposed : 0
      if (rate >= minRate) hot.push(name)
      else cold.push(name)
    }
    return { hot, cold, unknown }
  }

  /** 重建倒排索引（entries 变更后惰性重建，一次 O(总词数)）。 */
  function ensureIndex() {
    if (index) return index
    const docs = []
    const df = new Map()
    let totalLength = 0
    for (const entry of [...entries.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const tf = tokenize(documentOf(entry))
      const length = [...tf.values()].reduce((sum, n) => sum + n, 0)
      totalLength += length
      docs.push({ name: entry.name, tf, length, domain: entry.domain, description: entry.description })
      for (const token of tf.keys()) df.set(token, (df.get(token) || 0) + 1)
    }
    index = { docs, df, avgLength: docs.length > 0 ? totalLength / docs.length : 0, byName: new Map(docs.map((d) => [d.name, d])) }
    return index
  }

  /**
   * BM25 检索。已常驻的工具不返回（它在面上，不必再找来加载）。
   * @param {string} query
   * @param {{limit?: number, domain?: string, includeResident?: boolean}} [options]
   * @returns {Array<{name: string, score: number, domain: string, description: string, resident: boolean}>}
   */
  function search(query, { limit = 8, domain = '', includeResident = false } = {}) {
    const idx = ensureIndex()
    const qtf = tokenize(query)
    if (qtf.size === 0) return []
    const n = idx.docs.length || 1
    const scored = []
    for (const doc of idx.docs) {
      if (!includeResident && resident.has(doc.name)) continue
      if (domain && doc.domain && doc.domain !== domain) continue
      let score = 0
      for (const [token, qWeight] of qtf) {
        const f = doc.tf.get(token)
        if (!f) continue
        const docFreq = idx.df.get(token) || 0
        const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5))
        const denom = f + K1 * (1 - B + (B * doc.length) / (idx.avgLength || 1))
        score += qWeight * idf * ((f * (K1 + 1)) / denom)
      }
      if (score > 0) scored.push({ name: doc.name, score, domain: doc.domain, description: doc.description, resident: resident.has(doc.name) })
    }
    scored.sort((a, b) => (b.score - a.score) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return scored.slice(0, Math.max(1, limit))
  }

  /** 当前目录状态（诊断用）。 */
  function stats() {
    const total = entries.size
    const res = residentNames().length
    return { total, resident: res, deferred: Math.max(0, total - res), usageSamples: usage.size }
  }

  /** 清空（测试/卸载用）。 */
  function clear() {
    entries.clear()
    resident.clear()
    usage.clear()
    invalidate()
  }

  return {
    declare,
    forget,
    isResident,
    residentNames,
    deferredNames,
    observe,
    hotTools,
    search,
    stats,
    clear,
    /* 供测试与诊断读原文 */
    entryOf: (name) => entries.get(String(name || '')) || null,
  }
}

/**
 * 判断某路由是否支持 deferLoading（`toolUpdate === 'addition-only'` 才支持）。
 * 不支持时 DSH 会把所有 deferLoading 剥掉、全部立即加载，故这里也一律常驻，
 * 免得「以为省了、其实没省」并且检索工具变成空壳。
 * @param {string|undefined} toolUpdate
 */
export function supportsDeferLoading(toolUpdate) {
  return toolUpdate === 'addition-only'
}

/**
 * k 折交叉验证：用训练折的冷热先验去评测试折的题，避免「拿同一批调用循环论证」。
 *
 * 为什么需要这一步：如果把全部历史调用同时当作「先验」和「考卷」，冷工具的定义本身就是
 * 从考卷里挑出来的，指标必然好看而无意义。切成 k 折后，测试折里的工具在训练折里可能
 * 样本不足（→unknown→常驻）或确实冷（→进目录），两种情形都按真实规则走一遍。
 *
 * @param {Array<{target: string}>} cases 全部用例
 * @param {string[]} names 参与切分的工具名（通常取用例里出现过的全部目标）
 * @param {(train: Array) => Map<string,{exposed:number,calls:number}>} statsBuilder 训练折 → 冷热证据
 * @param {{folds?: number, topK?: number, minRate?: number, minExposed?: number}} [options]
 */
export function crossValidate(cases, names, statsBuilder, { folds = 5, topK = 8, minRate = 0.2, minExposed = 3 } = {}) {
  const k = Math.max(2, Math.min(10, Number(folds) || 5))
  /* 按工具名而不是按题目轮转：同一工具的题必须落进同一折，否则测试折会「见过」该工具的
   * 冷热证据，切分就失效了。 */
  const bucket = new Map()
  for (const name of names) bucket.set(name, hashOf(name) % k)
  const results = []
  for (let fold = 0; fold < k; fold++) {
    const train = []
    const test = []
    for (const one of cases) {
      const which = bucket.get(one.target) ?? 0
      if (which === fold) test.push(one)
      else train.push(one)
    }
    if (!test.length) continue
    const stats = statsBuilder(train)
    const catalog = createToolCatalog()
    /* 先把训练折的证据灌进目录（冷热判定只认 evidence，不认 declare 顺序），再按结论决定常驻。 */
    for (const [name, value] of stats) catalog.observe(name, value)
    const { cold } = catalog.hotTools(minRate, minExposed)
    const coldSet = new Set(cold)
    for (const name of names) {
      /* 目录里必须有它才检索得到；常驻与否由冷热决定 —— unknown/hot 常驻（与 shouldDefer 同口径）。 */
      catalog.declare({ name, description: '', parameters: null }, coldSet.has(name) ? undefined : { resident: true })
    }
    results.push({ fold, test, stats, catalog })
  }
  void topK
  return results
}

/** 稳定的字符串散列（FNV-1a 32 位），保证同一工具名每次都落同一折。 */
function hashOf(text) {
  let h = 0x811c9dc5
  const s = String(text)
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}
