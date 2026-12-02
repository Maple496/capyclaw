/**
 * @capyclaw/service-host 运行时调优层。
 *
 * 默认值与进化搜索（evolution/ NSGA-II）的 founder 基线保持一致；
 * 生产环境可用 DSH_TUNING_JSON 覆盖（按包名分组），测试/评估用 setTuning 注入。
 *
 * 2026-11-26：新增静态资源读盘策略与 dispatch 热路径开关。它们过去是写死的实现
 * （每次 stat 校验的 LRU 读缓存、shared-host URL 复用），现在是**可测量的方案维度**：
 * 同一接口下「缓存怎么校验」只影响延迟/内存/新鲜度三个可观测指标，不影响 HTTP 语义。
 * 语义约束（任何组合都必须满足）：content-type/content-length/cache-control 与文件真实状态一致；
 * 除 staticCacheMode=ttl 明确限定新鲜度窗口外，其余模式不得返回已被改写的内容。
 */

const DEFAULTS = {
  /* 端口被占时向后顺延扫描的次数上限（非 strictPort） */
  portScanLimit: 50,
  /* 复用既有实例的 /healthz 探测超时
   * 200ms 由进化搜索固化（evolution/，2026-11-01）：黑洞端口启动阻塞 425→227ms；
   * 健康实例 RTT 1-3ms，仍有 60 倍以上余量。 */
  reuseProbeTimeoutMs: 200,
  /* 单实例锁：空/坏锁视为残留前的宽限 */
  lockFreshGraceMs: 2000,
  /* 优雅关闭：先等 N ms 再断开全部连接 */
  closeGraceMs: 50,
  /* 优雅关闭：强制完成的兜底时限 */
  closeForceMs: 1000,

  /* ── 静态资源读盘策略（2026-11-26 可进化） ──────────────────────────
   * validate —— 每请求 stat 一次，(size,mtime) 命中则免读盘
   * ttl      —— 完全不做 stat，按 TTL 复用缓存（最快；最多 stale staticCacheTTLms）
   * off      —— 不缓存，每请求读盘（最慢，但永远最新、内存占用为零）
   *
   * 2026-11-26 进化搜索结论：默认值由 validate 改为 ttl。
   * 证据（三份独立测量，机制一致）：staticServe 组 ×1.289（16 对，p=0.039）、
   * ×1.265（32 对，CI[1.18,1.35]）、×1.250（24 对，CI[1.19,1.31]）；
   * 由「少一次 stat」解释约 +26%，同批实测与机制预测的残余仅 ×1.01–1.03。
   * 反向探针 staticCacheMode=off 使 staticServe 降到 ×0.866（CI 不含 1），
   * 说明缓存本身的收益确实存在，ttl 只是把校验成本进一步去掉。
   * 取舍：窗口内（默认 1s）文件被替换不会立刻反映。静态资源是构建产物、
   * 由人刷新页面加载，1s 窗口不可感知；需要「改完立刻可见」的场景可注入
   * staticCacheMode=validate（env DSH_TUNING_JSON 或 setTuning），不必改代码。 */
  staticCacheMode: 'ttl',
  staticCacheTTLms: 1000,
  staticCacheMaxBytes: 16 * 1024 * 1024,
  staticCacheMaxEntries: 64,
  /* loopback origin 判定结果缓存条目上限（跨域写拦截的热路径） */
  originCacheMax: 64,
  /* shared-host 父 dispatch 已解析 URL 的一次性复用（省第二次 new URL） */
  urlParseReuse: true,
}

/** 可进化键的元信息：进化 harness 用它生成基因组（单一真源，勿手抄）。 */
export const TUNING_SPACE = {
  staticCacheMode: { kind: 'enum', values: ['validate', 'ttl', 'off'], default: 'ttl' },
  staticCacheTTLms: { kind: 'int', min: 0, max: 600000, default: 1000 },
  staticCacheMaxBytes: { kind: 'int', min: 0, max: 256 * 1024 * 1024, default: 16 * 1024 * 1024 },
  staticCacheMaxEntries: { kind: 'int', min: 0, max: 4096, default: 64 },
  originCacheMax: { kind: 'int', min: 0, max: 4096, default: 64 },
  urlParseReuse: { kind: 'bool', default: true },
}

let overrides = {}
let envLoaded = false

function normalize(key, value) {
  const spec = TUNING_SPACE[key]
  if (!spec) return value /* 非进化键：保持原样（由调用点语义解释） */
  if (spec.kind === 'enum') return spec.values.includes(value) ? value : spec.default
  if (spec.kind === 'bool') return typeof value === 'boolean' ? value : Boolean(value)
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
    const raw = process.env.DSH_TUNING_JSON
    if (!raw) return
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return
    const own = parsed['dsh-service-host'] && typeof parsed['dsh-service-host'] === 'object'
      ? parsed['dsh-service-host']
      : parsed
    for (const key of Object.keys(DEFAULTS)) {
      if (own[key] !== undefined) overrides[key] = normalize(key, own[key])
    }
  } catch { /* 非法 JSON 静默忽略：调优失败不能阻塞启动 */ }
}

/** 当前生效参数（默认值 + env + setTuning 覆盖）。 */
export function tuning() {
  loadEnv()
  return { ...DEFAULTS, ...overrides }
}

/** 测试/评估注入。只接受已知键，避免拼写错误静默生效。 */
export function setTuning(patch = {}) {
  loadEnv()
  for (const [key, value] of Object.entries(patch)) {
    if (key in DEFAULTS) overrides[key] = normalize(key, value)
  }
}

/** 恢复到默认值 + env 覆盖。 */
export function resetTuning() {
  overrides = {}
  envLoaded = false
}

export const TUNING_DEFAULTS = { ...DEFAULTS }

/** 与默认值不同的键（报告只列真正被改的项）。 */
export function tuningDiff(patch = {}) {
  const resolved = { ...DEFAULTS, ...patch }
  const diff = {}
  for (const [key, spec] of Object.entries(TUNING_SPACE)) {
    if (resolved[key] !== spec.default) diff[key] = { from: spec.default, to: resolved[key] }
  }
  return diff
}