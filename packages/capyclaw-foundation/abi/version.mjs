/**
 * 版本与范围：能力声明用 `^1` / `^1.2.0` / `>=1.2` / `1.x` / 精确版本。
 *
 * 只实现这份 ABI 需要的语义，不引入 semver 依赖：
 * - `^1.2.3` → >=1.2.3 且同主版本；`^0.2.3` → >=0.2.3 且同次版本（0.x 约定）
 * - `~1.2.3` → >=1.2.3 且同次版本
 * - `1.x` / `1.*` → 同主版本
 * - `>=` `>` `<=` `<` `=` 前缀
 * - 裸版本 → 精确匹配（比较时忽略末位 0）
 */

export function parseVersion(text) {
  if (typeof text !== 'string') return null
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-[0-9A-Za-z.-]+)?$/.exec(text.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)]
}

function compareParts(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return 0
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
    if (compareParts(current, base) < 0) return false
    return base[0] === 0 ? current[0] === 0 && current[1] === base[1] : current[0] === base[0]
  }
  if (raw.startsWith('~')) {
    const base = parseVersion(raw.slice(1))
    if (!base) return false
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
