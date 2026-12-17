/**
 * 端口活动台账 —— 「谁被操作过、操作了多少次」的唯一事实来源。
 *
 * 由来：以前每次工具调用都会强弹一扇窗，很吵。现在改成：**调用只记账，不弹窗**；
 * DSH 界面右下角有一个浮动图标（@capyclaw/portal-hud），显示最近被操作过的端口
 * 与累计次数（封顶 99+），点端口才真的开窗。
 *
 * 落盘位置：`$DSH_HOME/portal-ledger.json`（缺省 `~/.dsh/portal-ledger.json`），
 * 与 `services.json` 同级 —— 跨进程（桥 / broker / HUD 宿主）共享同一份账本。
 *
 * 并发：读-改-写在 4KB 级别的小文件上同步完成，原子写（tmp + rename）。
 * 台账是「展示用的计数」，丢一次更新无伤大雅，不做文件锁。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const VERSION = 1

/** 最多保留多少个端口（按 lastAt 排序）——浮动面板不需要无限历史。 */
const MAX_PORTS = 24

/** 计数上限：面板上显示 99+，但内部仍继续累加（1024 封顶，避免数字无限膨胀）。 */
const MAX_COUNT = 1024

function homeDir() {
  const env = String(process.env.DSH_HOME || '').trim()
  if (env) return env
  return path.join(os.homedir(), '.dsh')
}

/** 台账文件路径；`DSH_PORTAL_LEDGER` 可覆盖（测试用）。 */
export function ledgerPath() {
  const override = String(process.env.DSH_PORTAL_LEDGER || '').trim()
  if (override) return override
  return path.join(homeDir(), 'portal-ledger.json')
}

function emptyLedger() {
  return { version: VERSION, updatedAt: new Date().toISOString(), total: 0, ports: [] }
}

/** 从 URL 里取端口号（`http://127.0.0.1:<port>/` → `<port>`；取不到返回 0）。 */
export function servicePort(url) {
  const text = String(url || '')
  const hit = text.match(/^https?:\/\/[^/:]+:(\d+)/i)
  return hit ? Number(hit[1]) : 0
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const url = String(raw.url || '')
  const id = String(raw.id || '')
  if (!url && !id) return null
  return {
    id,
    title: String(raw.title || id || url),
    url,
    port: Number(raw.port || servicePort(url) || 0) || null,
    count: Math.max(0, Math.min(MAX_COUNT, Number(raw.count) || 0)),
    firstAt: String(raw.firstAt || raw.lastAt || ''),
    lastAt: String(raw.lastAt || ''),
    window: raw.window && typeof raw.window === 'object' ? { ...raw.window } : null,
  }
}

/**
 * 同一个服务重启后端口会变（`ports.main: "auto"`）：台账必须按 **id** 认人，
 * 不能按 URL 认 —— 否则旧端口的死条目会一直留在面板上，点它就是「打不开」。
 * 读到历史遗留的重复条目时合并：计数相加，保留最新一条的地址。
 */
function mergeDuplicates(ports) {
  const merged = []
  const byKey = new Map()
  for (const one of ports) {
    const key = one.id || one.url
    const known = byKey.get(key)
    if (!known) {
      byKey.set(key, one)
      merged.push(one)
      continue
    }
    const [newer, older] = String(one.lastAt) >= String(known.lastAt) ? [one, known] : [known, one]
    newer.count = Math.min(MAX_COUNT, newer.count + older.count)
    newer.firstAt = older.firstAt || newer.firstAt
    if (!newer.url && older.url) {
      newer.url = older.url
      newer.port = older.port
    }
    const index = merged.indexOf(older)
    if (index >= 0) merged[index] = newer
    byKey.set(key, newer)
  }
  return merged
}

/** 读台账；文件不存在/损坏时返回空台账（永不抛）。 */
function readLedgerFromDisk() {
  const file = ledgerPath()
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return emptyLedger()
  }
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    return emptyLedger()
  }
  const raw = Array.isArray(parsed?.ports) ? parsed.ports.map(normalizeEntry).filter(Boolean) : []
  const ports = mergeDuplicates(raw)
  ports.sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))
  const visible = ports.slice(0, MAX_PORTS)
  const total = visible.reduce((sum, one) => sum + one.count, 0)
  return {
    version: VERSION,
    updatedAt: String(parsed?.updatedAt || ''),
    total,
    ports: visible,
  }
}

/* 热路径（每次工具调用都会 recordActivity）省掉「每次重读 + JSON.parse」：
 * 按 (file, mtime, size) 判定缓存是否仍有效；外部进程改过账本会触发重读。
 * 写入仍保持同步原子落盘（调用方与测试都依赖 recordActivity 返回即可见）。 */
let cachedLedger = null
let cachedFile = ''
let cachedStamp = ''

function ledgerStamp(file) {
  try {
    const st = fs.statSync(file, { bigint: true })
    return `${st.mtimeNs}:${st.size}`
  } catch (error) {
    return error.code === 'ENOENT' ? 'missing' : `error:${error.code}`
  }
}

function writeLedger(ledger) {
  const file = ledgerPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* 忽略 */ }
    throw error
  }
}

export function readLedger() {
  const file = ledgerPath()
  const stamp = ledgerStamp(file)
  if (cachedLedger && cachedFile === file && cachedStamp === stamp) return cachedLedger
  const value = readLedgerFromDisk()
  cachedLedger = value
  cachedFile = file
  cachedStamp = ledgerStamp(file)
  return value
}

/**
 * 记一次活动：同一端口 count +1（封顶 99+ 展示）。
 *
 * 调用方（MCP 桥 / service-broker）在**每次**工具调用时调用它，
 * 这里只碰一个小 JSON 文件，失败也只吞掉 —— 记账绝不能拖慢或打断工具调用。
 */
export function recordActivity(input = {}) {
  const url = String(input.url || '')
  const id = String(input.id || '')
  if (!url && !id) return null
  const at = String(input.at || new Date().toISOString())
  const ledger = readLedger()
  /* 按 id 认人：服务重启换了端口，是同一条记录换地址，而不是第二条端口。 */
  const existing = id
    ? ledger.ports.find((one) => one.id === id)
    : ledger.ports.find((one) => one.url === url)
  if (existing) {
    existing.count = Math.min(MAX_COUNT, existing.count + 1)
    existing.lastAt = at
    if (url) {
      existing.url = url
      existing.port = Number(input.port || servicePort(url) || 0) || existing.port || null
    }
    if (input.title) existing.title = String(input.title)
    if (input.window && typeof input.window === 'object') existing.window = { ...input.window }
  } else {
    ledger.ports.unshift(normalizeEntry({
      id,
      title: input.title || id || url,
      url,
      port: input.port || servicePort(url),
      count: 1,
      firstAt: at,
      lastAt: at,
      window: input.window || null,
    }))
  }
  ledger.ports.sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))
  ledger.ports = ledger.ports.slice(0, MAX_PORTS)
  ledger.total = ledger.ports.reduce((sum, one) => sum + one.count, 0)
  ledger.updatedAt = at
  try {
    writeLedger(ledger)
    cachedLedger = ledger
    cachedFile = ledgerPath()
    cachedStamp = ledgerStamp(cachedFile)
  } catch {
    cachedLedger = null
    /* 记不上就算了，绝不影响调用方 */
  }
  const saved = id
    ? ledger.ports.find((one) => one.id === id)
    : ledger.ports.find((one) => one.url === url)
  return saved || null
}

/** 清空计数（浮动面板上的「清空」按钮）。 */
export function resetLedger() {
  const ledger = emptyLedger()
  try {
    writeLedger(ledger)
    cachedLedger = ledger
    cachedFile = ledgerPath()
    cachedStamp = ledgerStamp(cachedFile)
  } catch {
    cachedLedger = null
    /* 忽略 */
  }
  return ledger
}
