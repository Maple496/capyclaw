/**
 * 搜索空间定义：把两个底座包里的「策略/调优空间」合并成一份基因组规格。
 *
 * 单一真源原则：基因的可选值**不在这里手抄**，而是从两个包各自的 SPACE 导出物
 * （`@capyclaw/asset-service` 的 STRATEGY_SPACE、`@capyclaw/service-host` 的 TUNING_SPACE）
 * 读取。这样将来包内新增/修改基因，进化实验自动跟上，不会出现「实验测的是旧空间」。
 *
 * 2026-12-01：原先第三组「存储形态基因」（payloadCodec/cacheSizeKb/mmapSizeMb/…）来自
 * work-store，该包已删除（作品改由各套件会话目录自持），那组基因没有作用面，一并移除。
 *
 * 本文件只补充两类实验侧信息（包本身不该知道）：
 *   1. 连续型基因的**离散阶梯**——均匀采样 [min,max] 会浪费评估预算在「1MB 和 2.7MB
 *      没有区别」的区间上；改成有工程意义的档位序列，等于把搜索空间限制在可解释的档位上。
 *   2. 非法/降级等位基因（`unsafe`）——明确放弃某个不变量的方案。它们不进主搜索，
 *      只作为「安全的代价」消融实验对照（见 evolution/ablation.mjs）。
 */
import { STRATEGY_SPACE } from '../layers/l1-drivers/capyclaw-asset-service/src/strategy.mjs'
import { TUNING_SPACE } from '../layers/l1-drivers/capyclaw-service-host/src/tuning.mjs'

const KB = 1024
const MB = 1024 * 1024

/** 连续型基因的工程档位（升序）。int 基因的等位基因集合就是它。 */
const INT_LADDERS = {
  /* asset-service */
  deliveryBufferMaxBytes: [0, 64 * KB, 256 * KB, 1 * MB, 4 * MB, 16 * MB, 64 * MB],
  verifiedCacheMax: [0, 64, 512, 4096, 16384, 65536],
  /* service-host */
  staticCacheTTLms: [0, 100, 1000, 5000, 60000, 600000],
  staticCacheMaxBytes: [0, 1 * MB, 4 * MB, 16 * MB, 64 * MB, 256 * MB],
  staticCacheMaxEntries: [0, 8, 64, 512, 4096],
  originCacheMax: [0, 16, 64, 512, 4096],
}

/**
 * 明确放弃某个不变量的等位基因（不进主搜索，只进消融实验）：
 *   verify=trust      —— 放弃「GET 到的字节必须与内容地址一致」这条完整性承诺
 *   writeMode=direct  —— 放弃「新对象要么完整可见、要么不可见」这条原子性承诺
 */
const UNSAFE_ALLELES = new Set(['verify:trust', 'writeMode:direct'])

const GROUP_OF_PACKAGE = {
  asset: 'asset',
  host: 'host',
}

function toGene(group, key, spec) {
  const base = { group, key, kind: spec.kind, default: spec.default }
  if (spec.kind === 'enum') {
    base.choices = [...spec.values]
  } else if (spec.kind === 'bool') {
    base.choices = [true, false]
  } else if (spec.kind === 'int') {
    const ladder = INT_LADDERS[key]
    if (!ladder) throw new Error(`spec: 缺少 int 基因 ${key} 的档位定义`)
    base.choices = ladder.filter((v) => v >= spec.min && v <= spec.max)
    if (base.choices.length === 0) throw new Error(`spec: ${key} 档位与 [${spec.min},${spec.max}] 无交集`)
  } else {
    throw new Error(`spec: 未知 kind ${spec.kind}（${key}）`)
  }
  base.unsafeChoices = base.choices.filter((v) => UNSAFE_ALLELES.has(`${key}:${v}`))
  base.safeChoices = base.choices.filter((v) => !UNSAFE_ALLELES.has(`${key}:${v}`))
  base.ladder = spec.kind === 'int'
  return base
}

/** 基因组规格（数组顺序即报告与 CSV 的列顺序，保持稳定）。 */
export const GENES = Object.freeze([
  ...Object.entries(STRATEGY_SPACE).map(([key, spec]) => toGene(GROUP_OF_PACKAGE.asset, key, spec)),
  ...Object.entries(TUNING_SPACE).map(([key, spec]) => toGene(GROUP_OF_PACKAGE.host, key, spec)),
])

export const GENE_KEYS = Object.freeze(GENES.map((g) => g.key))
export const GENE_BY_KEY = Object.freeze(Object.fromEntries(GENES.map((g) => [g.key, g])))

if (new Set(GENE_KEYS).size !== GENE_KEYS.length) {
  throw new Error('spec: 基因键在两个包里重名，不能扁平合并')
}

/** 每个基因的包分组，用于把扁平基因组还原成 env JSON 的两组。 */
export const GENE_GROUP = Object.freeze(Object.fromEntries(GENES.map((g) => [g.key, g.group])))

/** 默认基因组 = 2026-11-25/26 生产行为（founder 基线）。 */
export const DEFAULT_GENOME = Object.freeze(
  Object.fromEntries(GENES.map((g) => [g.key, g.default])),
)

/** 基因数量（变异率换算用）。 */
export const GENE_COUNT = GENES.length

export function describeSpace() {
  return GENES.map((g) => ({
    key: g.key,
    group: g.group,
    kind: g.kind,
    default: g.default,
    options: g.choices.length,
    safeOptions: g.safeChoices.length,
    ladder: g.ladder,
    optionsList: g.choices,
  }))
}