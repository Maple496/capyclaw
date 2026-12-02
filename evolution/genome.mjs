/**
 * 基因组操作：采样、变异、交叉、归一化、签名、注入用 env。
 *
 * 基因组是扁平对象 `{ 基因键: 值 }`（两个包的键不重名，见 spec.mjs 的检查）。
 * 所有取值都被**夹紧到规格里的等位基因**：只有档位上的值会被真正评估，
 * 这样报告里的每个数字都对应一个可解释的工程选择，而不是随机小数。
 */
import { GENES, GENE_BY_KEY, GENE_KEYS, DEFAULT_GENOME, GENE_GROUP } from './spec.mjs'

/** 某基因当前允许的等位基因（默认排除 unsafe）。 */
export function allelesOf(key, { allowUnsafe = false } = {}) {
  const gene = GENE_BY_KEY[key]
  if (!gene) throw new Error(`genome: 未知基因 ${key}`)
  return allowUnsafe ? gene.choices : gene.safeChoices
}

/** 把任意值夹紧到最近的合法等位基因（enum/bool 取原值或默认；int 取最近档位）。 */
export function snapAllele(key, value, { allowUnsafe = false } = {}) {
  const gene = GENE_BY_KEY[key]
  if (!gene) throw new Error(`genome: 未知基因 ${key}`)
  const options = allelesOf(key, { allowUnsafe })
  if (gene.kind !== 'int') {
    return options.includes(value) ? value : gene.default
  }
  const n = Number(value)
  if (!Number.isFinite(n)) return gene.default
  let best = options[0]
  let bestDist = Math.abs(options[0] - n)
  for (const opt of options) {
    const d = Math.abs(opt - n)
    if (d < bestDist) {
      best = opt
      bestDist = d
    }
  }
  return best
}

/** 归一化任意（可能缺键/非法值）基因组 → 完整合法基因组。 */
export function normalizeGenome(partial = {}, opts = {}) {
  const out = {}
  for (const key of GENE_KEYS) {
    out[key] = partial[key] === undefined
      ? snapAllele(key, DEFAULT_GENOME[key], opts)
      : snapAllele(key, partial[key], opts)
  }
  return out
}

export function defaultsGenome() {
  return { ...DEFAULT_GENOME }
}

/** 均匀随机基因组（每个基因独立均匀取等位基因）。 */
export function randomGenome(rng, opts = {}) {
  const out = {}
  for (const key of GENE_KEYS) out[key] = rng.pick(allelesOf(key, opts))
  return out
}

/**
 * 变异：每个基因以 rate 概率改动。
 * 连续型（int 阶梯）优先「走一格」而不是任意跳——这是局部搜索，比全随机更能爬坡；
 * 但有小概率跳任意档位，避免卡在单峰。enum/bool 直接重采样为不同值。
 */
export function mutateGenome(genome, rng, rate = 1 / GENE_KEYS.length, opts = {}) {
  const out = { ...genome }
  let changed = 0
  for (const key of GENE_KEYS) {
    if (!rng.bool(rate)) continue
    const gene = GENE_BY_KEY[key]
    const options = allelesOf(key, opts)
    if (options.length <= 1) continue
    if (gene.kind === 'int' && rng.bool(0.8)) {
      const idx = options.indexOf(out[key])
      const dir = rng.bool() ? 1 : -1
      const nextIdx = Math.min(options.length - 1, Math.max(0, (idx < 0 ? 0 : idx) + dir))
      if (options[nextIdx] !== out[key]) {
        out[key] = options[nextIdx]
        changed++
      }
    } else {
      const alt = options.filter((v) => v !== out[key])
      if (alt.length > 0) {
        out[key] = rng.pick(alt)
        changed++
      }
    }
  }
  /* 保底：一个都没变时强制改一个基因，避免子代与父代完全相同浪费一次评估。
     注意必须只从「真的有其它等位基因」的基因里挑：像 writeMode 的安全集合只有
     atomic 一个值（direct 属不安全、不进主搜索），挑到它就会静默保底失败。 */
  if (changed === 0) {
    const mutable = GENE_KEYS.filter((key) => allelesOf(key, opts).some((v) => v !== out[key]))
    if (mutable.length > 0) {
      const key = rng.pick(mutable)
      out[key] = rng.pick(allelesOf(key, opts).filter((v) => v !== out[key]))
    }
  }
  return out
}

/**
 * 均匀交叉：逐基因以 0.5 概率取自父本/母本。
 * 这里不做「整段保留」交叉：基因之间没有天然的邻接关系（它们分属两个包），
 * 按位均匀交叉反而更不容易破坏已发现的良好组合。
 */
export function crossoverGenomes(a, b, rng, opts = {}) {
  const out = {}
  for (const key of GENE_KEYS) {
    const value = rng.bool() ? a[key] : b[key]
    out[key] = snapAllele(key, value, opts)
  }
  return out
}

/** 稳定签名（可作 Map 键）：键序固定，值用类型前缀避免 1 与 '1' 混淆。 */
export function genomeSignature(genome) {
  const parts = []
  for (const key of GENE_KEYS) {
    const v = genome[key]
    const tag = typeof v === 'boolean' ? 'b' : typeof v === 'number' ? 'n' : 's'
    parts.push(`${key}=${tag}:${v}`)
  }
  return parts.join(';')
}

/** 与默认基因组不同的基因（报告只列真正改过的）。 */
export function genomeDiff(genome) {
  const diff = {}
  for (const key of GENE_KEYS) {
    if (genome[key] !== DEFAULT_GENOME[key]) diff[key] = { from: DEFAULT_GENOME[key], to: genome[key] }
  }
  return diff
}

/** 生成子进程 env：每个包各读自己的 env 变量，值按包分组。 */
export function genomeEnv(genome) {
  const groups = { asset: {}, host: {} }
  for (const key of GENE_KEYS) {
    const group = GENE_GROUP[key]
    if (!groups[group]) groups[group] = {}
    groups[group][key] = genome[key]
  }
  return {
    DSH_ASSET_STRATEGY_JSON: JSON.stringify({ 'dsh-asset-service': groups.asset }),
    DSH_TUNING_JSON: JSON.stringify({ 'dsh-service-host': groups.host }),
  }
}

/** 扁平化（CSV/表格用）：值直接可读，不加类型前缀。 */
export function flatGenome(genome) {
  const out = {}
  for (const key of GENE_KEYS) out[key] = genome[key]
  return out
}

/** 人类可读的简短描述（日志用）。 */
export function genomeLabel(genome, maxEntries = 4) {
  const diff = genomeDiff(genome)
  const entries = Object.entries(diff)
  if (entries.length === 0) return 'default'
  const shown = entries.slice(0, maxEntries).map(([k, v]) => `${k}=${v.to}`)
  return shown.join(',') + (entries.length > maxEntries ? `,+${entries.length - maxEntries}` : '')
}

export { GENES, GENE_KEYS, DEFAULT_GENOME }