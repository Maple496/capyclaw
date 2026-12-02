/**
 * 版本与范围：能力声明用 `^1` / `^1.2.0` / `>=1.2` / `1.x` / 精确版本。
 *
 * 只实现这份 ABI 需要的语义，不引入 semver 依赖：
 * - `^1.2.3` → >=1.2.3 且同主版本；`^0.2.3` → >=0.2.3 且同次版本；
 *   `^0.0.3` → >=0.0.3 且同补丁（0.0.x 约定，semver 标准）
 * - `~1.2.3` → >=1.2.3 且同次版本
 * - `1.x` / `1.*` → 同主版本
 * - `>=` `>` `<=` `<` `=` 前缀
 * - 裸版本 → 精确匹配（比较时忽略末位 0）
 * - prerelease 保留并参与比较：1.0.0-beta < 1.0.0；带 prerelease 的版本只满足
 *   同 [major,minor,patch] 且同样带 prerelease 的范围（semver 标准，避免预发布
 *   版本被当成正式版本放行）。
 */

export function parseVersion(text) {
  if (typeof text !== 'string') return null
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(text.trim())
  if (!match) return null
  const parts = [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)]
  parts.prerelease = match[4] || null
  return parts
}

function comparePrerelease(a, b) {
  /* 无 prerelease > 有 prerelease（1.0.0 > 1.0.0-beta）。 */
  if (!a && !b) return 0
  if (!a) return 1
  if (!b) return -1
  const left = a.split('.')
  const right = b.split('.')
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i]
    const y = right[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) {
      const d = Number(x) - Number(y)
      if (d !== 0) return d < 0 ? -1 : 1
    } else if (xn !== yn) {
      return xn ? -1 : 1   // 数字标识符 < 字母数字标识符
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

function compareParts(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return comparePrerelease(a.prerelease || null, b.prerelease || null)
}

export function compareVersions(a, b) {
  const left = typeof a === 'string' ? parseVersion(a) : a
  const right = typeof b === 'string' ? parseVersion(b) : b
  if (!left || !right) return NaN
  return compareParts(left, right)
}

/**
 * @param {string} version 提供方版本，如 '1.2.3'
 * @param {string} range 需求范围，如 '^1'
 * @returns {boolean}
 */
export function satisfies(version, range) {
  const current = parseVersion(version)
  if (!current) return false
  const raw = String(range ?? '').trim()
  if (!raw || raw === '*' || raw === 'x') return true

  if (raw.startsWith('^')) {
    const base = parseVersion(raw.slice(1))
    if (!base) return false
    /* prerelease 只满足同 [major,minor,patch] 且带 prerelease 的范围（semver 标准），
     * 避免 1.1.0-beta 被 ^1.0.0 当正式版本放行。 */
    if (current.prerelease && (!base.prerelease
      || current[0] !== base[0] || current[1] !== base[1] || current[2] !== base[2])) return false
    if (compareParts(current, base) < 0) return false
    if (base[0] === 0) {
      /* 0.0.x caret 收紧到补丁位：^0.0.3 只容 0.0.3，不容 0.0.9。 */
      if (base[1] === 0) return current[0] === 0 && current[1] === 0 && current[2] === base[2]
      return current[0] === 0 && current[1] === base[1]
    }
    return current[0] === base[0]
  }
  if (raw.startsWith('~')) {
    const base = parseVersion(raw.slice(1))
    if (!base) return false
    if (current.prerelease && (!base.prerelease
      || current[0] !== base[0] || current[1] !== base[1] || current[2] !== base[2])) return false
    return compareParts(current, base) >= 0 && current[0] === base[0] && current[1] === base[1]
  }
  if (raw.startsWith('>=')) {
    const base = parseVersion(raw.slice(2))
    return Boolean(base) && compareParts(current, base) >= 0
  }
  if (raw.startsWith('<=')) {
    const base = parseVersion(raw.slice(2))
    return Boolean(base) && compareParts(current, base) <= 0
  }
  if (raw.startsWith('>')) {
    const base = parseVersion(raw.slice(1))
    return Boolean(base) && compareParts(current, base) > 0
  }
  if (raw.startsWith('<')) {
    const base = parseVersion(raw.slice(1))
    return Boolean(base) && compareParts(current, base) < 0
  }
  if (raw.startsWith('=')) return satisfies(version, raw.slice(1))

  const xRange = /^(\d+)(?:\.(\d+))?\.[x*]$/.exec(raw)
  if (xRange) {
    const major = Number(xRange[1])
    const minor = xRange[2] === undefined ? null : Number(xRange[2])
    return current[0] === major && (minor === null || current[1] === minor)
  }

  const exact = parseVersion(raw)
  return Boolean(exact) && compareParts(current, exact) === 0
}

/**
 * 范围是否「语义合法」（区别于「合法但不满足」）。供加载器把非法范围单独报
 * E_SCHEMA，而不是误归因成「能力不可用」误导排障。空范围视为「任意」，合法。
 */
export function isValidRange(range) {
  const raw = String(range ?? '').trim()
  if (!raw || raw === '*' || raw === 'x') return true
  if (/^[\^~]/.test(raw)) return Boolean(parseVersion(raw.slice(1)))
  if (/^(>=|<=)/.test(raw)) return Boolean(parseVersion(raw.slice(2)))
  if (/^[><]/.test(raw)) return Boolean(parseVersion(raw.slice(1)))
  if (raw.startsWith('=')) return isValidRange(raw.slice(1))
  if (/^(\d+)(?:\.(\d+))?\.[x*]$/.test(raw)) return true
  return Boolean(parseVersion(raw))
}
