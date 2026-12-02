/**
 * 登录态保险箱：把「登录成功过」的 cookie 存到所有会话共享的一处，
 * 下次任何会话（新的对话、被回收后重启的浏览器）拉起浏览器时先注入回去。
 *
 * 为什么不是共享 profile：
 *   一个 Chromium profile 同一时刻只能被一个浏览器进程占用（ProcessSingleton 锁）。
 *   多个会话共用一个 profile 会撞锁，而撞锁的兜底逻辑会去「清理占用者」——等于把
 *   另一个正在工作的会话杀掉。所以共享的是 cookie（可复制、可合并），不是进程。
 *
 * 为什么只在会话结束时落盘 + 启动时注入：
 *   注入太晚（页面已加载）没用；保存太频繁要每次动作都跨进程取一次 cookie。
 *   这里跟随标签日志的节奏（动作后节流保存），并在 shutdown 时强制落盘一次。
 *
 * 安全边界：
 *   cookie 里含会话令牌，落盘位置与 Chromium 自己的 profile 同级（同在 hostDir 的
 *   上级目录）。它不扩大暴露面（profile 本来就存着同一批 cookie），但也不该被同步到
 *   任何共享位置；DSH_BROWSER_LOGIN_VAULT=false 可整机关闭。
 */
import fs from 'node:fs'
import path from 'node:path'

const VAULT_VERSION = 1
/* 单站点的 cookie 数量有限，但保险箱是跨站点合并的：给一个上限防止无限增长。 */
const MAX_COOKIES = 4000

export function vaultDir(hostDir) {
  /* hostDir 是 <root>/sessions/<会话>，上一级 = 所有会话共享。 */
  return path.join(hostDir, '..', 'login-vault')
}

export function vaultFile(hostDir) {
  return path.join(vaultDir(hostDir), 'cookies.json')
}

function sameSiteOf(value) {
  const v = String(value || '')
  return v === 'Strict' || v === 'Lax' || v === 'None' ? v : 'Lax'
}

/** 把 Playwright 的 cookie 收敛成「可以原样喂回 addCookies」的形状。 */
export function toSettableCookie(cookie, nowMs = Date.now()) {
  if (!cookie || typeof cookie !== 'object') return null
  const name = String(cookie.name || '')
  const domain = String(cookie.domain || '')
  if (!name || !domain) return null
  const expires = Number(cookie.expires)
  /* expires === -1 是会话 cookie；已过期的丢掉，别把死 cookie 注回去。 */
  if (Number.isFinite(expires) && expires > 0 && expires * 1000 <= nowMs) return null
  /* CHIPS（分区 cookie）没法跨 profile 原样重建，跳过而不是注错。 */
  if (cookie.partitionKey) return null
  return {
    name,
    value: String(cookie.value ?? ''),
    domain,
    path: String(cookie.path || '/'),
    expires: Number.isFinite(expires) ? expires : -1,
    httpOnly: !!cookie.httpOnly,
    secure: !!cookie.secure,
    sameSite: sameSiteOf(cookie.sameSite),
  }
}

function cookieKey(c) {
  return `${c.domain}|${c.path}|${c.name}`
}

/** 读保险箱；文件缺失/损坏/版本不符都当成「没有」。 */
export function readVault(hostDir, nowMs = Date.now()) {
  try {
    const data = JSON.parse(fs.readFileSync(vaultFile(hostDir), 'utf8'))
    if (!data || data.version !== VAULT_VERSION || !Array.isArray(data.cookies)) return []
    return data.cookies.map((c) => toSettableCookie(c, nowMs)).filter(Boolean)
  } catch { return [] }
}

export function vaultSummary(hostDir, nowMs = Date.now()) {
  try {
    const data = JSON.parse(fs.readFileSync(vaultFile(hostDir), 'utf8'))
    if (!data || data.version !== VAULT_VERSION) return null
    /* 只读/解析一次：直接对已解析的 cookies 计有效条数（与 readVault 的
       toSettableCookie(...).filter(Boolean) 同口径），不再二次读盘 + 解析。 */
    const list = Array.isArray(data.cookies) ? data.cookies : []
    let count = 0
    for (const c of list) if (toSettableCookie(c, nowMs)) count += 1
    return { cookies: count, savedAt: data.savedAt || '' }
  } catch { return null }
}

/**
 * 合并写入（不是覆盖）：不同站点/不同快照各存一部分，后写的同键覆盖先写的。
 * 返回写入后的条数，方便调用方记录日志。
 */
export function writeVault(hostDir, cookies, nowMs = Date.now()) {
  const merged = new Map()
  for (const c of readVault(hostDir, nowMs)) merged.set(cookieKey(c), c)
  for (const c of (cookies || [])) {
    const normalized = toSettableCookie(c, nowMs)
    if (normalized) merged.set(cookieKey(normalized), normalized)
  }
  const list = [...merged.values()].slice(-MAX_COOKIES)
  const dir = vaultDir(hostDir)
  fs.mkdirSync(dir, { recursive: true })
  const file = vaultFile(hostDir)
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ version: VAULT_VERSION, savedAt: new Date(nowMs).toISOString(), cookies: list }))
  fs.renameSync(tmp, file)
  return list.length
}

/** 显式退出登录（或用户要求清空）时用：删掉保险箱，下次不注入。 */
export function clearVault(hostDir) {
  try { fs.rmSync(vaultFile(hostDir)) } catch { /* 本来就没有 */ }
}
