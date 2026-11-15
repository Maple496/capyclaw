/**
 * 网关的路径与名字规则：所有「从 URL 里读出来的东西」都必须先过这里。
 *
 * 设计前提：网关挂在 DSH 自带 Web 服务的同源前缀下，一个写坏的路径解析立刻
 * 变成「读宿主上任意文件」或「代理到任意地址」。所以本文件只做两件事——
 * **把外部输入收敛成有限形状**，以及**把绝对路径钉死在允许的根里**。
 */
import fs from 'node:fs'
import path from 'node:path'

/** 会话 id 的安全形状：DSH 的 sid 是 uuid 或 `session-<uuid>`，留一点余量但不放行分隔符。 */
export const SID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** 条目名：相对路径，逐段 `[A-Za-z0-9._-]`，不允许空段、`..`、前导点。 */
const SEGMENT_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/

/**
 * 校验并归一化会话 id。
 * @returns {string|null} 合法时返回原值，否则 null（调用方回 400，不要静默兜底）
 */
export function normalizeSid(raw) {
  const value = String(raw ?? '').trim()
  if (!value || !SID_RE.test(value)) return null
  /* `.` / `..` 这类在正则下已经不可能通过（首字符必须字母数字），这里只挡纯点形状。 */
  if (/^\.+$/.test(value)) return null
  return value
}

/**
 * 校验条目名（`f/report.html` 里的 `report.html`，或 `app/preview` 里的 `preview`）。
 * @returns {string|null} 归一化后的 posix 相对路径；非法返回 null
 */
export function normalizeName(raw) {
  const value = String(raw ?? '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!value) return null
  const segments = value.split('/')
  if (segments.length > 8) return null
  for (const segment of segments) {
    if (!segment || !SEGMENT_RE.test(segment)) return null
    if (segment === '.' || segment === '..') return null
  }
  return segments.join('/')
}

/**
 * 拆分 `/s/<sid>/<kind>/<name...>`。
 * @param {string} rest 已经去掉 `/s` 前缀的路径（以 `/` 开头）
 * @returns {{sid:string, kind:'f'|'app', name:string}|null}
 */
export function splitTarget(rest) {
  const value = String(rest ?? '')
  const parts = value.split('/').filter(Boolean)
  if (parts.length < 2) return null
  let sid
  try {
    sid = normalizeSid(decodeURIComponent(parts[0]))
  } catch {
    /* 坏转义（`%zz`）在 decodeURIComponent 处就抛，按非法处理，不要冒泡成 500。 */
    return null
  }
  if (!sid) return null
  const kind = parts[1]
  if (kind !== 'f' && kind !== 'app') return null
  const rest2 = parts.slice(2).join('/')
  if (!rest2) return { sid, kind, name: '' }
  let name
  try {
    name = normalizeName(decodeURIComponent(rest2))
  } catch {
    /* 坏转义（`%zz`）在 decodeURIComponent 处就抛，按非法处理。 */
    return null
  }
  if (!name) return null
  return { sid, kind, name }
}

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.pdf', 'application/pdf'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mp3', 'audio/mpeg'],
  ['.wasm', 'application/wasm'],
  ['.zip', 'application/zip'],
])

export function mimeFor(file) {
  return MIME.get(path.extname(String(file)).toLowerCase()) || 'application/octet-stream'
}

export function isHtmlMime(mime) {
  return /^text\/html\b/i.test(String(mime))
}

/**
 * 把「注册表里记的绝对路径」变成可以安全读的文件句柄。
 *
 * 两道校验：realpath 之后必须仍是文件（挡符号链接跳到别处、挡目录），
 * 并且必须落在 `allow` 里的某个根之内（网关只发自己发布过的东西，
 * 不做任意目录透传）。
 *
 * @param {string} absPath
 * @param {string[]} allowRoots
 * @returns {{ok:true, real:string, size:number, mtimeMs:number}|{ok:false, error:string, status:number}}
 */
export function resolveStaticFile(absPath, allowRoots) {
  const target = String(absPath ?? '')
  if (!target || !path.isAbsolute(target)) return { ok: false, error: '条目路径不是绝对路径', status: 500 }
  let real
  try {
    real = fs.realpathSync(target)
  } catch {
    return { ok: false, error: '产物文件已不存在（可能被清理或改名）', status: 404 }
  }
  const roots = (allowRoots || []).filter(Boolean).map((root) => {
    try { return fs.realpathSync(root) } catch { return null }
  }).filter(Boolean)
  if (roots.length) {
    const lower = process.platform === 'win32'
    const hit = roots.some((root) => {
      const a = lower ? root.toLowerCase() : root
      const b = lower ? real.toLowerCase() : real
      return b === a || b.startsWith(a + path.sep)
    })
    if (!hit) return { ok: false, error: '产物路径不在允许的根目录内', status: 403 }
  }
  let stat
  try {
    stat = fs.statSync(real)
  } catch {
    return { ok: false, error: '产物文件不可读', status: 404 }
  }
  if (!stat.isFile()) return { ok: false, error: '条目指向的不是文件', status: 404 }
  return { ok: true, real, size: stat.size, mtimeMs: stat.mtimeMs }
}

/**
 * 目录型产物（导出的 ppt / 带 assets 的 html 目录）用的安全子路径解析。
 *
 * 与 `resolveStaticFile` 的区别：这里允许「一个条目 = 一个目录」，只要子路径
 * 逃不出这个目录。产物目录整体发布是真实需求——导出的 html 很少是单文件，
 * 逼用户把每个 css/js 都注册一遍只会让人绕过网关。
 *
 * @param {string} dir 条目的绝对目录
 * @param {string} rel 形如 `assets/app.css` 的相对子路径
 */
export function safeChild(dir, rel) {
  const cleaned = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (cleaned.split('/').some((segment) => segment.startsWith('.'))) {
    return { ok: false, error: '路径里不允许隐藏段', status: 400 }
  }
  let base
  try {
    base = fs.realpathSync(dir)
  } catch {
    return { ok: false, error: '产物目录已不存在', status: 404 }
  }
  const joined = path.resolve(base, cleaned || '.')
  const guard = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
  if (guard(joined) !== guard(base) && !guard(joined).startsWith(guard(base) + path.sep)) {
    return { ok: false, error: '路径越出了产物目录', status: 403 }
  }
  let real
  try {
    real = fs.realpathSync(joined)
  } catch {
    return { ok: false, error: '文件不存在', status: 404 }
  }
  if (guard(real) !== guard(base) && !guard(real).startsWith(guard(base) + path.sep)) {
    return { ok: false, error: '路径越出了产物目录（符号链接）', status: 403 }
  }
  let stat
  try {
    stat = fs.statSync(real)
  } catch {
    return { ok: false, error: '文件不可读', status: 404 }
  }
  return { ok: true, real, size: stat.size, isDirectory: stat.isDirectory() }
}

/** 把绝对路径压成给人看的形式（错误信息/索引页用，不泄露太多）。 */
export function displayPath(absPath) {
  const value = String(absPath ?? '')
  if (!value) return ''
  return path.basename(value)
}
