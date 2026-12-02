/**
 * Canvas 运行时调优参数（单一真源，构建时复制到 server/tuning.mjs）。
 * 基线沿用 ppt-bridge 的 NSGA-II 进化搜索膝点解；生产可用
 * CANVAS_TUNING_JSON 环境变量覆盖（见 applyTuningFromEnv）。
 *
 * 注意：本模块同时被 src/mcp 与构建后的 server/ 使用，禁止依赖插件内其它模块。
 */

export const DEFAULT_TUNING = Object.freeze({
  /* 编辑器长轮询：越小延迟越低，越大空闲 CPU 越低。 */
  watchPollMs: 75,
  watchTimeoutSec: 20,
  watchTimeoutMaxSec: 30,

  /* MCP 客户端等待回执的节奏。statusPollMs=50：本地回环轮询开销可忽略，
   * 写工具尾延迟从 ~100ms 量化降到 ~50ms（bench 实测见 build/bench.mjs）。 */
  statusPollMs: 50,
  pushBaseDeadlineMs: 12000,
  pushPerOpMs: 50,

  /* HTTP 宿主超时。 */
  httpRequestTimeoutMs: 30000,
  httpHeadersTimeoutMs: 10000,
  httpKeepAliveTimeoutMs: 5000,

  /* 状态持久化。 */
  journalMaxBytes: 2 * 1024 * 1024,
  stateCompact: true,

  /* 影子显示器：无真实编辑器窗口时，服务端自动维持一个无头 Chromium 显示器，
   * 保证截图/渲染始终走真像素。fail-safe：解析不到 playwright-core / Chromium
   * 时自动禁用，工具退回离线渲染，绝不因缺浏览器而报错。 */
  shadowDisplay: true,
  shadowReconcileMs: 5000,
  shadowMaxConcurrent: 4,

  /* 无头观察兜底（表面生命周期标准 §7）：截图在写路径快速失败后，轮询等影子
   * 补位。预算 = shadowReconcileMs*2 + shadowWaitMarginMs（默认 12s），节奏
   * shadowWaitPollMs≈500ms。只影响观察路径，写路径仍毫秒级快速失败（标准 P2）。 */
  shadowWaitPollMs: 500,
  shadowWaitMarginMs: 2000,

  /* 请求体与 MCP 批量上限（canvas 文档可内嵌 dataURL 图片，body 上限放宽）。 */
  bodyLimitBytes: 12 * 1024 * 1024,
  mcpBatchLimit: 100,
})

const NUMERIC_KEYS = new Set([
  'watchPollMs', 'watchTimeoutSec', 'watchTimeoutMaxSec', 'statusPollMs',
  'pushBaseDeadlineMs', 'pushPerOpMs', 'httpRequestTimeoutMs', 'httpHeadersTimeoutMs',
  'httpKeepAliveTimeoutMs', 'journalMaxBytes', 'bodyLimitBytes', 'mcpBatchLimit',
  'shadowReconcileMs', 'shadowMaxConcurrent', 'shadowWaitPollMs', 'shadowWaitMarginMs',
])

let current = { ...DEFAULT_TUNING }

function sanitize(patch) {
  const next = {}
  for (const [key, raw] of Object.entries(patch || {})) {
    if (!(key in DEFAULT_TUNING)) continue
    if (key === 'stateCompact' || key === 'shadowDisplay') {
      if (typeof raw === 'boolean') next[key] = raw
      continue
    }
    if (!NUMERIC_KEYS.has(key)) continue
    const value = Number(raw)
    if (Number.isFinite(value) && value >= 0) next[key] = value
  }
  return next
}

export function getTuning() {
  return current
}

/** 仅供测试使用：设置当前进程内的调优参数。 */
export function setTuning(patch) {
  current = { ...current, ...sanitize(patch) }
  return current
}

export function resetTuning() {
  current = { ...DEFAULT_TUNING }
  return current
}

/** 生产覆盖：CANVAS_TUNING_JSON='{"watchPollMs":100}'。非法值静默忽略。 */
export function applyTuningFromEnv(env = process.env) {
  const raw = env && env.CANVAS_TUNING_JSON
  if (!raw) return current
  try {
    return setTuning(JSON.parse(raw))
  } catch {
    return current
  }
}

applyTuningFromEnv()
