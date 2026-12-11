/**
 * 套件能力（capability）契约的审计规则——纯函数，不碰文件系统。
 *
 * 为什么单独抽出来：规则本身是「套件接口面对外承诺」的唯一判据，一旦只长在某个脚本的
 * 顶层过程里，就只能靠跑全仓 CI 才知道它还对不对（写错了没人发现）；抽成纯函数后
 * `scripts/test/capability-audit.test.mjs` 能用假清单逐条钉死每条规则的**正例与反例**，
 * 而 `scripts/checks/check-plugin-contracts.mjs` 只负责「读盘 + 拼输入 + 输出结论」。
 *
 * 输入（全部由调用方准备好，模块不读盘）：
 *   contracts        meta/plugin-contracts.json 的 contracts 数组（模块只挑 kind='capability'）
 *   manifests        [{ file, key, realName }]：每个清单包一行，key 是清单里的键，realName 是
 *                    path 下 package.json 的真实包名
 *   provided         Map<capability, Map<pkgName, version>>：谁声明提供了哪个版本
 *   required         Map<capability, Map<pkgName, range>>：谁声明依赖了哪个区间
 *   knownPackages    Set<pkgName>：仓库里真实存在的包（目录包 + 清单包）
 *   isRetiredPackage (pkgName) => boolean
 * 输出：{ errors, warnings }，文案与旧闸保持一致，避免既有 CI 输出漂移。
 *
 * 版本语义复用 suite-kit 的 manifest.mjs（项目里 `^` 表示「同 major 且 cmp>=0」，不是 npm 的
 * caret-0 规则）；这里不另写一份 semver，否则同一个清单在组合期与静态闸下会有两套结论。
 */
import { isValidRange, versionSatisfies } from '../../../layers/l2-libraries/capyclaw-suite-kit/src/manifest.mjs'

export const CAPABILITY_KIND = 'capability'

export function auditCapabilities({
  contracts = [],
  manifests = [],
  provided = new Map(),
  required = new Map(),
  knownPackages = new Set(),
  isRetiredPackage = () => false,
} = {}) {
  const errors = []
  const warnings = []

  /* 规则 0：清单身份。清单键必须是真实 npm 包名——rows/activation 用名字关联包，
   * 裸名或别名会让关联静默失配（2026-12-11：capyclaw-service-broker 写成 dsh-service-broker）。 */
  for (const { file, key, realName } of manifests) {
    if (realName && realName !== key) {
      errors.push(`${file}: packages.${key} 指向的包名是 ${realName}（清单键必须是 npm 包名）`)
    }
  }

  /* 规则 1：登记表自身结构。能力可以是多提供方（doc.model / editor.bridge），
   * 所以用 providers[] 表达归属，不用单数 owner。 */
  const entries = new Map()
  for (const entry of contracts) {
    if (entry?.kind !== CAPABILITY_KIND) continue
    if (entries.has(entry.name)) errors.push(`登记表重复声明 ${CAPABILITY_KIND} ${entry.name}`)
    entries.set(entry.name, entry)
    if (!Array.isArray(entry.providers) || entry.providers.length === 0) {
      errors.push(`能力契约 ${entry.name} 必须声明非空 providers 数组`)
      continue
    }
    if (entry.owner) errors.push(`能力契约 ${entry.name} 用 providers 表达归属，不用 owner`)
    if (!isValidRange(entry.versionRange)) errors.push(`能力契约 ${entry.name} 的 versionRange 不是合法 semver range: ${entry.versionRange}`)
    for (const provider of entry.providers) {
      if (!knownPackages.has(provider)) errors.push(`能力契约 ${entry.name} 的提供方不存在于仓库：${provider}`)
      if (isRetiredPackage(provider)) errors.push(`能力契约 ${entry.name} 的提供方已退役：${provider}`)
    }
  }

  const providersOf = (entry) => (Array.isArray(entry?.providers) ? entry.providers : [])

  /* 规则 2：提供方。名字必须登记；提供方必须在登记的 providers 里；版本落在 versionRange 内；
   * 多提供方版本不一致只警告（同一 ABI 应当同版本，但允许过渡期并存）。 */
  for (const [cap, byPkg] of provided) {
    const entry = entries.get(cap)
    if (!entry) {
      errors.push(`未登记的套件能力：'${cap}' 由 ${[...byPkg.keys()].join(', ')} 提供（先登记到 meta/plugin-contracts.json）`)
      continue
    }
    for (const [pkg, version] of byPkg) {
      if (!providersOf(entry).includes(pkg)) {
        errors.push(`套件能力 '${cap}' 出现未登记的提供方：${pkg}（登记为 ${providersOf(entry).join(', ')}）`)
      }
      if (isValidRange(entry.versionRange) && !versionSatisfies(entry.versionRange, version)) {
        errors.push(`套件能力 '${cap}' 的提供方版本越界：${pkg}@${version}，登记区间 ${entry.versionRange}`)
      }
    }
    const versions = [...byPkg.values()]
    if (new Set(versions).size > 1) {
      warnings.push(`套件能力 '${cap}' 的多提供方版本不一致：${[...byPkg].map(([pkg, version]) => `${pkg}@${version}`).join(', ')}（同一 ABI 应当同版本）`)
    }
  }

  /* 规则 3：消费方。名字必须登记；区间合法；且至少有一个提供方的声明版本能满足它——
   * 否则组合期必然失败，应当在这里就红，而不是等到装机器上。 */
  for (const [cap, byPkg] of required) {
    const entry = entries.get(cap)
    if (!entry) {
      errors.push(`套件依赖了未登记的能力：'${cap}' 被 ${[...byPkg.keys()].join(', ')} requires（先登记）`)
      continue
    }
    const versions = [...(provided.get(cap)?.values() ?? [])]
    for (const [pkg, range] of byPkg) {
      if (!isValidRange(range)) {
        errors.push(`${pkg} 的 requires.capabilities.${cap} 不是合法 semver range: ${range}`)
        continue
      }
      if (!versions.some((version) => versionSatisfies(range, version))) {
        const actual = versions.length ? versions.join(', ') : '仓库里没有任何提供方'
        errors.push(`${pkg} 依赖 '${cap}' ${range}，但没有提供方满足（现状：${actual}）`)
      }
    }
  }

  /* 规则 4：反向过期检查。登记了却没人提供、或登记的提供方没在清单里声明 → 警告（不阻断）。 */
  for (const [cap, entry] of entries) {
    if (entry.status === 'retired') continue
    const real = provided.get(cap)
    if (!real) { warnings.push(`登记的能力 '${cap}' 在套件清单里没有任何提供方（登记过期？）`); continue }
    for (const provider of providersOf(entry)) {
      if (!real.has(provider)) warnings.push(`能力 '${cap}' 登记的提供方 ${provider} 没有在清单里声明它`)
    }
  }

  return { errors, warnings }
}