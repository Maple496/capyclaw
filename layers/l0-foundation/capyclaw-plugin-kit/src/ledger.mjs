/**
 * @capyclaw/plugin-kit/ledger —— capyclaw 全插件统一操作/状态台账（append-only JSONL）。
 *
 * 设计目标（2026-11-25 用户要求「统一管理、是否工作/工作状态如何都记录」）：
 *   - 单一存储：每个 profile 一份 `plugin-data/capyclaw/plugin-log.jsonl`，所有底盘
 *     （wizard 管理操作、suite-kit 挂载状态、service-host 服务生命周期/运行时错误）
 *     往同一份台账追加，读取面统一查询，不按插件各写各的。
 *   - 只记事件不记噪音：管理操作结果、挂载/退让/降级/失败/释放、listen/dispatch 错误。
 *   - 永不反噬宿主：所有写盘 try/catch 吞错（台账坏了不能影响插件激活）。
 *   - 环形上限：超过 maxBytes（默认 2MB）轮转为 `.1`（保留一代历史），不无限增长。
 *   - 去重聚合在读取侧：fingerprint = hash(name + code + 归一化栈顶/消息前三行)，
 *     同指纹累加 count/firstAt/lastAt，复发一眼可见；原始行保留审计轨迹。
 *   - 纯本地：不上传、不记会话内容；导出由用户手动脱敏。
 *
 * 依赖方向：仅 node 内置模块（fs/path/crypto），任何底盘都可安全 import。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

/** 台账文件名（profile 的 plugin-data/capyclaw/ 下）。 */
export const LEDGER_FILENAME = 'plugin-log.jsonl'

/**
 * profile 目录 → 台账绝对路径；profileDir 缺席返回 null（调用方降级为不记录）。
 *
 * 测试进程的兜底（2026-11-27 加的硬护栏）：`node --test` 跑的是真进程，
 * `DSH_PROFILE_DIR` 往往就带着用户真实 profile。测试里 mount 一个工作台，就会把
 * `demo-workbench` / `zz-hosttest-diag` / `real-network` 这些假名字、以及 `factory boom`
 * 这类故意抛的错误写进**用户真实台账**——排障时会当成真故障查（我曾照着一行
 * `demo-workbench bail-missing-services` 追了一轮，实际是单测）。
 * 所以：测试进程（node:test 会设 NODE_TEST_CONTEXT）里，除非 profileDir 指向临时目录，
 * 一律不记台账。测试要断言台账就显式指到 temp——这也正是测试该做的事。
 */
export function ledgerFileFor(profileDir) {
  if (!profileDir) return null
  const target = path.resolve(profileDir)
  if (process.env.NODE_TEST_CONTEXT && !isInsideTempDir(target)) return null
  return path.join(target, 'plugin-data', 'capyclaw', LEDGER_FILENAME)
}

/** 路径是否落在系统临时目录下（大小写不敏感，Windows 用）。 */
function isInsideTempDir(target) {
  const tmp = path.resolve(os.tmpdir())
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const a = norm(target)
  const b = norm(tmp)
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : `${b}${path.sep}`)
}

/**
 * 复发指纹：name + code + 归一化消息/栈顶前三行（数字/地址抹平），
 * 同一缺陷的不同实例（端口号、时间戳、pid 不同）归到同一指纹。
 */
export function fingerprintOf({ name, code, message, stackTop } = {}) {
  const head = String(stackTop || message || '')
    .split('\n').slice(0, 3).join('|')
    .replace(/0x[0-9a-f]+/gi, '')
    .replace(/\d+/g, '#')
  const basis = `${name || ''}::${code || ''}::${head}`
  return crypto.createHash('sha1').update(basis).digest('hex').slice(0, 12)
}

const clip = (v, n) => (typeof v === 'string' && v.length > n ? `${v.slice(0, n)}\n…(truncated)` : v)

/** 归一化一条台账记录：补 at/pid/fingerprint，截断超长 message/stackTop。 */
export function normalizeEntry(entry = {}) {
  const e = {
    at: typeof entry.at === 'number' ? entry.at : Date.now(),
    pid: process.pid,
    source: entry.source || 'unknown',
    name: entry.name || null,
    suite: entry.suite || null,
    version: entry.version || null,
    specKind: entry.specKind || null,
    phase: entry.phase || 'runtime',
    action: entry.action || null,
    ok: entry.ok !== false,
    degraded: entry.degraded === true,
    code: entry.code || null,
    message: clip(entry.message || null, 2000),
    stackTop: clip(entry.stackTop || null, 1200),
    mountPath: entry.mountPath || null,
    url: entry.url || null,
    jobId: entry.jobId || null,
  }
  e.fingerprint = entry.fingerprint || fingerprintOf(e)
  return e
}

/**
 * 追加一条记录（best-effort，绝不抛错）。超 maxBytes 先轮转 `.1`。
 * @returns {object|null} 归一化后的记录；file 缺席或写失败返回 null。
 */
export function appendLedger(entry, { file, maxBytes = 2 * 1024 * 1024 } = {}) {
  if (!file) return null
  try {
    const e = normalizeEntry(entry)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      const st = fs.statSync(file)
      if (st.size > maxBytes) { try { fs.renameSync(file, `${file}.1`) } catch { /* 轮转失败继续追加 */ } }
    } catch { /* 新文件 */ }
    fs.appendFileSync(file, `${JSON.stringify(e)}\n`)
    return e
  } catch {
    return null
  }
}

/**
 * 读取台账（坏行跳过）。filter：since(epoch ms)/name(匹配 name 或 suite)/source/
 * errorsOnly(ok===false)/degradedOnly；limit 上限 2000，返回时间序尾部。
 */
export function readLedger({ file, since = 0, name = null, source = null, errorsOnly = false, degradedOnly = false, limit = 200 } = {}) {
  if (!file) return []
  let raw = ''
  try { raw = fs.readFileSync(file, 'utf8') } catch { return [] }
  const out = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line)
      if (e && typeof e === 'object') out.push(e)
    } catch { /* 坏行跳过 */ }
  }
  let rows = out.filter((e) => (e.at || 0) >= since)
  if (name) rows = rows.filter((e) => e.name === name || e.suite === name)
  if (source) rows = rows.filter((e) => e.source === source)
  if (errorsOnly) rows = rows.filter((e) => e.ok === false)
  if (degradedOnly) rows = rows.filter((e) => e.degraded === true)
  const n = Math.max(1, Math.min(Number(limit) || 200, 2000))
  return rows.slice(-n)
}

/** 按指纹聚合：复发计数 + 首末时间 + 最近一条样本（count 降序）。 */
export function aggregateLedger(entries = []) {
  const groups = new Map()
  for (const e of entries) {
    const key = e.fingerprint || fingerprintOf(e)
    const g = groups.get(key) || { fingerprint: key, name: e.name, code: e.code, count: 0, firstAt: e.at, lastAt: e.at, message: e.message, stackTop: e.stackTop }
    g.count += 1
    g.firstAt = Math.min(g.firstAt, e.at || g.firstAt)
    if ((e.at || 0) >= g.lastAt) { g.lastAt = e.at || g.lastAt; g.message = e.message; g.stackTop = e.stackTop }
    groups.set(key, g)
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
}

/**
 * 健康摘要：窗口内（默认 24h）按 name 汇总 events/errors/degraded/lastAction，
 * 外加 top 指纹（默认 5 条），供 capyclaw_health 一眼看出「谁没在工作/谁在复发」。
 */
export function summarizeLedger(entries = [], { windowMs = 24 * 3600 * 1000, top = 5, now = Date.now() } = {}) {
  const rows = entries.filter((e) => (e.at || 0) >= now - windowMs)
  const per = new Map()
  for (const e of rows) {
    const key = e.name || e.suite || e.source || '?'
    const p = per.get(key) || { name: key, events: 0, errors: 0, degraded: 0, lastAt: 0, lastAction: null, lastOk: null }
    p.events += 1
    if (e.ok === false) p.errors += 1
    if (e.degraded === true) p.degraded += 1
    if ((e.at || 0) >= p.lastAt) { p.lastAt = e.at || p.lastAt; p.lastAction = e.action; p.lastOk = e.ok }
    per.set(key, p)
  }
  return {
    windowMs,
    events: rows.length,
    errors: rows.filter((e) => e.ok === false).length,
    per: [...per.values()].sort((a, b) => b.errors - a.errors || b.lastAt - a.lastAt),
    top: aggregateLedger(rows.filter((e) => e.ok === false)).slice(0, top),
  }
}