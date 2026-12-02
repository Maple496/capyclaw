/**
 * @capyclaw/asset-service 运行时策略层。
 *
 * 为什么需要这一层：store 的内部结构（读时如何校验、如何落盘、大对象如何投递）
 * 是**可替换的实现方案**，不是唯一正确的写法。把方案写成可开关的策略，
 * 对外接口（createFileAssetStore/createAssetRoutes、/assets 的 HTTP 语义、
 * 内容寻址与不可变承诺）保持不变，内部才能被独立测量、独立替换。
 *
 * 默认值 = 2026-11-25 优化固化的生产行为（性能优化前是 hash-always / 无缓存 / 直接写）。
 * 这也是进化搜索的 founder 基线：默认值不解释成「最优」，只解释成「当前生产基线」。
 *
 * 覆盖顺序（后者覆盖前者）：
 *   1. DEFAULTS
 *   2. env `DSH_ASSET_STRATEGY_JSON`（扁平对象，或按包名分组 { "dsh-asset-service": {...} }）
 *   3. createFileAssetStore({ strategy }) 显式传入（评估器/子进程用这个隔离注入）
 *   4. setStrategy(patch)（进程内测试用）
 *
 * 关键约束：任何策略组合都**不得**破坏以下不变量，违反即为非法基因组：
 *   - 内容寻址：id = sha256(data)，GET 到的字节必须与 id 一致（除 verify=trust 明确放弃这条）；
 *   - 落盘原子性：新对象要么完整可见、要么不可见（writeMode=direct 明确放弃这条）；
 *   - 头部语义：content-length / content-type / cache-control 与对象真实状态一致。
 */

/** 策略空间：既是默认值真源，也是进化搜索的基因组定义（单一真源，勿在别处手抄）。 */
export const STRATEGY_SPACE = {
  /**
   * 读时完整性校验方案。
   *   stat-cache  —— (size,mtime) 未变则跳过全量 sha256（当前生产默认，见下面 verified 注释）
   *   hash-always —— 每次读都全量复核 sha256（最强完整性，大对象热读 CPU 成本最高）
   *   trust       —— 只 stat、完全不复核（最快，**放弃内容寻址的完整性承诺**：
   *                  磁盘损坏/外部篡改会被原样返回。进化搜索里它是被约束淘汰的那一类）
   */
  verify: { kind: 'enum', values: ['stat-cache', 'hash-always', 'trust'], default: 'stat-cache' },
  /**
   * meta（content-type/size 侧车文件）读取缓存。
   *   off   —— 每次读 data 都 stat + readFileSync + JSON.parse 一次 meta（当前生产默认）
   *   mtime —— 按 meta 文件 mtime 缓存解析结果；meta 被改写 ⇒ mtime 变 ⇒ 重读
   * 注意：off 是当前默认，不代表最优——这正是进化要回答的问题之一。
   */
  metaCache: { kind: 'enum', values: ['off', 'mtime'], default: 'off' },
  /**
   * 去重命中时的 meta 写入策略。
   *   skip    —— 读一次小 JSON 比对，一致则不重写（当前生产默认）
   *   rewrite —— 无条件重写 meta（多一次 tmp+rename，但绝不漏更新）
   */
  dedupeMeta: { kind: 'enum', values: ['skip', 'rewrite'], default: 'skip' },
  /**
   * 落盘方式。
   *   atomic —— 写临时文件 + rename 原子可见（当前生产默认；崩溃不会留下半个对象）
   *   direct —— 直接写目标文件（少一次 rename，但崩溃/断电可能留下截断对象）
   */
  writeMode: { kind: 'enum', values: ['atomic', 'direct'], default: 'atomic' },
  /**
   * 落盘持久化强度。
   *   none —— 写完即返回（当前生产默认；依赖 OS 页缓存，崩溃可能丢最近写入）
   *   data —— 写后 fsync 数据文件（慢，但进程/系统崩溃后对象仍在）
   */
  fsync: { kind: 'enum', values: ['none', 'data'], default: 'none' },
  /**
   * HTTP GET 大对象投递方式（open() 旁路的形状）。
   *   hybrid —— ≤ deliveryBufferMaxBytes 整块 data，更大走 stream（当前生产默认）
   *   buffer —— 一律整块 data（简单，峰值内存随对象大小上涨）
   *   stream —— 一律惰性 stream（峰值内存低，小对象多一次事件循环回合）
   */
  delivery: { kind: 'enum', values: ['hybrid', 'buffer', 'stream'], default: 'hybrid' },
  /** hybrid 的分界点（字节）。0 = 全部走 stream；越大越倾向整块发送。 */
  deliveryBufferMaxBytes: { kind: 'int', min: 0, max: 64 * 1024 * 1024, default: 1024 * 1024 },
  /** 校验缓存条目上限（LRU）。0 = 关闭缓存（每次全量校验，等价于 hash-always 的成本）。 */
  verifiedCacheMax: { kind: 'int', min: 0, max: 65536, default: 4096 },
}

export const STRATEGY_DEFAULTS = Object.freeze(
  Object.fromEntries(Object.entries(STRATEGY_SPACE).map(([key, spec]) => [key, spec.default])),
)

/** env 里的分组名（历史命名沿用 dsh-asset-service）。 */
const ENV_GROUP = 'dsh-asset-service'

let overrides = {}
let envLoaded = false

function normalize(key, value) {
  const spec = STRATEGY_SPACE[key]
  if (!spec) return undefined
  if (spec.kind === 'enum') return spec.values.includes(value) ? value : spec.default
  if (spec.kind === 'int') {
    const n = Number(value)
    if (!Number.isFinite(n)) return spec.default
    return Math.min(spec.max, Math.max(spec.min, Math.round(n)))
  }
  return spec.default
}

function loadEnv() {
  if (envLoaded) return
  envLoaded = true
  try {
    const raw = process.env.DSH_ASSET_STRATEGY_JSON
    if (!raw) return
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return
    const own = parsed[ENV_GROUP] && typeof parsed[ENV_GROUP] === 'object' ? parsed[ENV_GROUP] : parsed
    for (const key of Object.keys(STRATEGY_SPACE)) {
      if (own[key] !== undefined) overrides[key] = normalize(key, own[key])
    }
  } catch { /* 非法 JSON 静默忽略：策略读失败不能阻塞服务启动 */ }
}

/**
 * 解析生效策略。patch 为显式覆盖（如 createFileAssetStore({ strategy: {...} })），
 * 未给的键回落到 env / 默认值。返回值总是完整、已校验的策略对象。
 */
export function resolveStrategy(patch = null) {
  loadEnv()
  const out = { ...STRATEGY_DEFAULTS, ...overrides }
  if (patch && typeof patch === 'object') {
    for (const key of Object.keys(STRATEGY_SPACE)) {
      if (patch[key] !== undefined) out[key] = normalize(key, patch[key])
    }
  }
  return out
}

/** 进程内注入（测试/评估用）。只接受已知键，避免拼写错误静默生效。 */
export function setStrategy(patch = {}) {
  loadEnv()
  for (const [key, value] of Object.entries(patch)) {
    const normalized = normalize(key, value)
    if (normalized !== undefined) overrides[key] = normalized
  }
}

/** 恢复默认值 + env 覆盖。 */
export function resetStrategy() {
  overrides = {}
  envLoaded = false
}

/**
 * 策略签名：稳定、可比较的规范字符串。用于归档去重、日志与报告
 * （同样的策略必须得到同一个签名，与键的书写顺序无关）。
 */
export function strategySignature(strategy) {
  const resolved = strategy && typeof strategy === 'object' && 'verify' in strategy
    ? strategy
    : resolveStrategy(strategy)
  const parts = []
  for (const key of Object.keys(STRATEGY_SPACE).sort()) parts.push(`${key}=${resolved[key]}`)
  return parts.join(';')
}

/** 与默认值不同的基因（报告里只列真正被改的项，避免噪声）。 */
export function strategyDiff(strategy) {
  const resolved = resolveStrategy(strategy)
  const diff = {}
  for (const [key, spec] of Object.entries(STRATEGY_SPACE)) {
    if (resolved[key] !== spec.default) diff[key] = { from: spec.default, to: resolved[key] }
  }
  return diff
}