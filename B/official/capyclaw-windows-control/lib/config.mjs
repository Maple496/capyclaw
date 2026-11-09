/**
 * windows-control 配置：插件配置 → relay 环境变量 → 上游启动参数。
 *
 * 纯函数，无 IO；relay 与测试共用同一份口径。
 */

export const DEFAULTS = Object.freeze({
  /** 上游 PyPI 包与版本。升级上游只需要改这里（或插件 config.package）。 */
  packageSpec: 'windows-mcp==0.8.8',
  /** windows-mcp 要求 Python >= 3.14；uv 会自动下载并托管该版本。 */
  python: '3.14',
  /** uvx 可执行文件；PATH 里没有时用 config.uvxPath 指向绝对路径。 */
  uvx: 'uvx',
  host: '127.0.0.1',
  port: 39660,
  startupTimeoutMs: 180000,
  requestTimeoutMs: 180000,
  stateless: true,
  telemetry: false,
  screenshotFlash: true,
  tools: [],
  excludeTools: [],
  mirror: '',
  logDir: '',
})

const MAX_TIMEOUT_MS = 30 * 60 * 1000

function asBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'boolean') return value
  const text = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(text)) return true
  if (['0', 'false', 'no', 'off'].includes(text)) return false
  return fallback
}

function asInt(value, fallback, min = 1000) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(MAX_TIMEOUT_MS, Math.max(min, Math.round(num)))
}

/** 逗号/空白分隔的工具名单；空项丢弃，重复项去重。 */
export function splitList(value) {
  if (Array.isArray(value)) return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))]
  if (typeof value !== 'string') return []
  return [...new Set(value.split(/[,\s]+/).map((item) => item.trim()).filter(Boolean))]
}

/** relay 进程的完整配置（环境变量 + 默认值）。 */
export function readConfig(env = process.env) {
  return {
    host: env.DSH_WINDOWS_MCP_HOST || DEFAULTS.host,
    port: Number(env.DSH_WINDOWS_MCP_PORT) || DEFAULTS.port,
    packageSpec: env.DSH_WINDOWS_MCP_PACKAGE || DEFAULTS.packageSpec,
    python: env.DSH_WINDOWS_MCP_PYTHON || DEFAULTS.python,
    uvx: env.DSH_WINDOWS_MCP_UVX || DEFAULTS.uvx,
    mirror: env.DSH_WINDOWS_MCP_MIRROR || DEFAULTS.mirror,
    tools: splitList(env.DSH_WINDOWS_MCP_TOOLS),
    excludeTools: splitList(env.DSH_WINDOWS_MCP_EXCLUDE_TOOLS),
    telemetry: asBool(env.DSH_WINDOWS_MCP_TELEMETRY, DEFAULTS.telemetry),
    screenshotFlash: asBool(env.DSH_WINDOWS_MCP_FLASH, DEFAULTS.screenshotFlash),
    stateless: asBool(env.DSH_WINDOWS_MCP_STATELESS, DEFAULTS.stateless),
    startupTimeoutMs: asInt(env.DSH_WINDOWS_MCP_STARTUP_TIMEOUT_MS, DEFAULTS.startupTimeoutMs),
    requestTimeoutMs: asInt(env.DSH_WINDOWS_MCP_REQUEST_TIMEOUT_MS, DEFAULTS.requestTimeoutMs),
    maxRestarts: asInt(env.DSH_WINDOWS_MCP_MAX_RESTARTS, 3, 0),
    logDir: env.DSH_WINDOWS_MCP_LOG_DIR || DEFAULTS.logDir,
  }
}

/**
 * 上游 `windows-mcp serve` 的参数（不含可执行文件本身）。
 * --tools 与 --exclude-tools 互斥：显式名单优先，传给上游由它裁决。
 */
export function buildUpstreamArgs(config, port) {
  const args = [
    '--python', config.python,
    '--from', config.packageSpec,
    'windows-mcp', 'serve',
    '--transport', 'streamable-http',
    '--host', DEFAULTS.host,
    '--port', String(port),
  ]
  if (config.tools.length) args.push('--tools', config.tools.join(','))
  else if (config.excludeTools.length) args.push('--exclude-tools', config.excludeTools.join(','))
  if (config.stateless) args.push('--stateless-http')
  return args
}

/** 上游子进程环境：默认关遥测，固定 UTF-8，镜像按需注入。 */
export function buildUpstreamEnv(config, base = process.env) {
  const env = {
    ...base,
    ANONYMIZED_TELEMETRY: config.telemetry ? 'true' : 'false',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    WINDOWS_MCP_DISABLE_FLASH: config.screenshotFlash ? '0' : '1',
  }
  if (config.mirror) env.UV_PYTHON_INSTALL_MIRROR = config.mirror
  return env
}

/** 插件 config → relay 环境变量；只输出有值的键，避免 "undefined" 被展开成字符串。 */
export function configToEnv(config = {}, pkgVersion = '0.0.0') {
  const env = { DSH_WINDOWS_MCP_VERSION: String(pkgVersion) }
  if (config.package) env.DSH_WINDOWS_MCP_PACKAGE = String(config.package)
  if (config.python) env.DSH_WINDOWS_MCP_PYTHON = String(config.python)
  if (config.uvxPath) env.DSH_WINDOWS_MCP_UVX = String(config.uvxPath)
  if (config.mirror) env.DSH_WINDOWS_MCP_MIRROR = String(config.mirror)
  if (config.logDir) env.DSH_WINDOWS_MCP_LOG_DIR = String(config.logDir)
  if (Array.isArray(config.tools) && config.tools.length) env.DSH_WINDOWS_MCP_TOOLS = config.tools.join(',')
  if (Array.isArray(config.excludeTools) && config.excludeTools.length) {
    env.DSH_WINDOWS_MCP_EXCLUDE_TOOLS = config.excludeTools.join(',')
  }
  if (config.telemetry !== undefined) env.DSH_WINDOWS_MCP_TELEMETRY = String(Boolean(config.telemetry))
  if (config.screenshotFlash !== undefined) env.DSH_WINDOWS_MCP_FLASH = String(Boolean(config.screenshotFlash))
  if (config.stateless !== undefined) env.DSH_WINDOWS_MCP_STATELESS = String(Boolean(config.stateless))
  if (config.startupTimeoutMs !== undefined) {
    env.DSH_WINDOWS_MCP_STARTUP_TIMEOUT_MS = String(config.startupTimeoutMs)
  }
  if (config.requestTimeoutMs !== undefined) {
    env.DSH_WINDOWS_MCP_REQUEST_TIMEOUT_MS = String(config.requestTimeoutMs)
  }
  return env
}
