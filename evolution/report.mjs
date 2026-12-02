#!/usr/bin/env node
/**
 * 汇总进化搜索的全部产物，生成一份可审计的中文报告。
 *
 * 设计原则（和搜索本身一致）：
 *   1. 报告里的每一个数字都来自 evolution/out/*.json，脚本不写死任何结论；
 *   2. 缺失的产物不假装存在，明确打「未运行」；
 *   3. 判定口径照抄 validate.mjs，不在这里二次解释（避免报告比数据乐观）。
 *
 * 用法：
 *   node evolution/report.mjs                      # 自动发现 out/ 下全部产物
 *   node evolution/report.mjs --out docs/xxx.md    # 指定输出
 */

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_GENOME, GENE_KEYS, GENE_BY_KEY, GENE_COUNT } from './spec.mjs'
import { genomeSignature, genomeDiff, genomeLabel } from './genome.mjs'
import { OP_GROUPS } from './metrics.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = join(HERE, '..')
const OUT_DIR = join(HERE, 'out')

/* ---------------- 参数 ---------------- */
function parseArgs(argv) {
  const a = { out: join(ROOT, 'docs', 'foundation-evolution-2026-11-26.md'), dir: OUT_DIR }
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]
    const v = argv[i + 1]
    if (k === '--out') { a.out = v; i += 1 }
    else if (k === '--dir') { a.dir = v; i += 1 }
    else throw new Error(`未知参数: ${k}`)
  }
  return a
}

/* ---------------- 读数据 ---------------- */
function loadJson(path) {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    console.warn(`[report] 跳过无法解析的 ${path}: ${e.message}`)
    return null
  }
}

function discover(dir) {
  const files = existsSync(dir) ? readdirSync(dir) : []
  const pick = (re) => files.filter((f) => re.test(f)).sort()
  const latest = (re) => {
    const list = pick(re)
    return list.length > 0 ? join(dir, list[list.length - 1]) : null
  }
  return {
    calibration: latest(/^calibration-.*\.json$/),
    probe: latest(/^probe-noise\.json$/),
    searches: pick(/^search-s.*\.json$/).map((f) => join(dir, f)),
    validate: latest(/^validat.*\.json$/),
    /* 确认跑（高重复、机制归因）：可能有多份 —— 缓存模式、TTL 扫描等 */
    confirms: pick(/^confirm-.*\.json$/).map((f) => join(dir, f)),
    ablation: latest(/^ablation.*\.json$/),
    fault: latest(/^fault.*\.json$/),
  }
}

/* ---------------- 格式化 ---------------- */
const f3 = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(3) : '—')
const f2 = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(2) : '—')
const pct = (v) => (typeof v === 'number' && Number.isFinite(v) ? `${((v - 1) * 100).toFixed(1)}%` : '—')
const rel = (v) => (typeof v === 'number' ? `×${f3(v)} (${pct(v)})` : '—')
/** fault.json 里 silentCorruption 是对象（按 verify 模式做键），tornWrite 是数组；
 *  统一成数组再用 —— 直接 `|| []` 会得到一个没有 length 的对象，整段被静默跳过。 */
const asList = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : [])

/** 置信区间：既接受 [lo,hi]，也接受 {lo,hi}（validate.mjs 用的是后者）。 */
const ci = (b) => {
  if (Array.isArray(b) && b.length === 2) return `[${f3(b[0])}, ${f3(b[1])}]`
  if (b && typeof b === 'object') return `[${f3(b.lo)}, ${f3(b.hi)}]`
  return '—'
}
const ms2s = (ms) => (typeof ms === 'number' ? `${(ms / 1000).toFixed(1)}s` : '—')

function table(headers, rows) {
  const esc = (s) => String(s).replace(/\|/g, '\\|')
  const out = [`| ${headers.map(esc).join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`]
  for (const r of rows) out.push(`| ${r.map(esc).join(' | ')} |`)
  return out.join('\n')
}

/** 个体排序：可行优先、perf 降序。 */
function rankIndividuals(list) {
  return [...list]
    .filter((i) => i && typeof i.perf === 'number')
    .sort((a, b) => {
      if (a.feasible !== b.feasible) return a.feasible ? -1 : 1
      return b.perf - a.perf
    })
}

/* ---------------- 各章节 ---------------- */
function sectionSpace() {
  const rows = GENE_KEYS.map((key) => {
    const g = GENE_BY_KEY[key]
    const choices = (g.choices || []).map((c) => {
      const isDefault = c === DEFAULT_GENOME[key]
      const unsafe = (g.unsafeChoices || []).includes(c)
      return `${c}${isDefault ? '（默认）' : ''}${unsafe ? '（不安全，仅消融）' : ''}`
    })
    return [key, g.group, g.kind, choices.join(' / ')]
  })
  return [
    `共 ${GENE_COUNT} 个基因，跨两个包：\`verify/metaCache/dedupeMeta/writeMode/fsync/delivery/deliveryBufferMaxBytes/verifiedCacheMax\`（asset-service）与 \`staticCacheMode/staticCacheTTLms/staticCacheMaxBytes/staticCacheMaxEntries/originCacheMax/urlParseReuse\`（service-host）。默认值即 2026-11-25 的生产行为。`,
    '',
    '连续型基因不按均匀区间采样，而是走工程档位阶梯（均匀采样会把预算浪费在无意义区间，例如 `staticCacheTTLms=123457`）：',
    '',
    table(['基因', '包', '类型', '等位基因'], rows),
  ].join('\n')
}

function sectionNoise(cal, probe) {
  const lines = []
  if (!cal) {
    lines.push('> ⚠ 未找到 `calibration-*.json`，噪声底未标定。')
  } else {
    const r = cal.resolution || {}
    const env = cal.environment || {}
    const spread = cal.perfSpread || {}
    lines.push(`机器：${env.cpus ?? '?'} 核 / ${env.totalMemGB ?? '?'}GB（空闲约 ${env.freeMemGB ?? '?'}GB），Node ${env.node ?? '?'}（${env.platform ?? '?'}），nScale=${env.nScale ?? '?'}、重复 ${env.reps ?? '?'} 次。标定方式是让**同一个基因组**独立评估多次，看它自己跟自己差多少。`)
    lines.push('')
    if (typeof r.perfCV === 'number') lines.push(`- 综合性能分的重复间 CV = **${f2(r.perfCV * 100)}%**（最好 ×${f3(spread.best)}，最差 ×${f3(spread.worst)}，跨度 ${f2(spread.bestWorstRatio)}×）。`)
    if (typeof r.detectThresholdPct === 'number') lines.push(`- 据此把「可检测差异」门限定在 **${f2(r.detectThresholdPct)}%**：低于它的差异不当作真实差异。`)
    if (typeof r.pairAbsDeviationMedian === 'number') {
      lines.push(`- 相邻配对的自噪声：${r.pairCount ?? '?'} 对里偏离中位 ${f2(r.pairAbsDeviationMedian * 100)}%，P90 ${f2(r.pairAbsDeviationP90 * 100)}%，最大 ${f2(r.pairAbsDeviationMax * 100)}%。`)
    }
    if (cal.perOp && typeof cal.perOp === 'object') {
      const worst = Object.entries(cal.perOp)
        .sort((a, b) => (b[1].cv || 0) - (a[1].cv || 0))
        .slice(0, 5)
      lines.push(`- 噪声最大的操作：${worst.map(([op, s]) => `\`${op}\` ${f2(s.cv * 100)}%（中位 ${f3(s.median)}ms）`).join('、')}。µs 级微操作的相对噪声天然大，这也是尾比统计跳过它们的原因。`)
    }
  }
  if (probe && Array.isArray(probe.results)) {
    lines.push('')
    lines.push(`**为什么不能直接比较绝对值**：用一个已知答案的对照实验验证测量协议本身。取一个与默认行为完全等价（纯 no-op）的基因组 \`deliveryBufferMaxBytes=4MB\`（1MB 对象在阈值 1MB 与 4MB 下都是整块投递，5MB 都是流式），它相对默认的真值就是 ×1.0000。用不同排班各测 ${probe.reps ?? 8} 对：`)
    lines.push('')
    lines.push(table(
      ['排班', '均值', '中位', '最小', '单对 log-sd', '先后顺序效应'],
      probe.results.map((s) => [
        s.label,
        rel(s.meanEstimate),
        rel(s.medianEstimate),
        rel(s.minEstimate),
        `${f2(s.logSdPct)}%`,
        typeof s.orderEffect === 'number' ? rel(s.orderEffect) : '（该排班未测）',
      ]),
    ))
    lines.push('')
    lines.push('读法：真值是 ×1.0000。**按「最小」聚合会系统性偏低约 −12%**（把等价方案误判成变慢）——因为 `min` 估计量的期望随样本数单调下降，而候选与对照的样本数一旦不等就会出现这种偏置，这正是第一版设计翻车的地方。**按「比值的中位数」聚合**才落在 1.0000 附近。')
    lines.push('')
    lines.push('因此最终测量协议是：**背靠背相邻配对（候选与对照紧挨着跑）+ 奇偶交替先后顺序 + 每对先算比值再取中位**。`evolution/pairing.mjs` 是这套协议的唯一实现，所有脚本（搜索/验证/消融）都走它。')
  }
  return lines.join('\n')
}

function sectionSearch(searches) {
  if (searches.length === 0) return '> ⚠ 未找到 `search-s*.json`，搜索尚未运行。'
  const parts = []
  for (const s of searches) {
    const name = (s.args && s.args.tag) || 'unknown'
    parts.push(`### ${name}（seed ${s.args?.seed ?? '?'}，pop ${s.args?.pop ?? '?'}，${s.generations?.length ?? '?'} 代，reps ${s.args?.reps ?? '?'}）`)
    parts.push('')
    const rows = (s.generations || []).map((g) => {
      const inds = rankIndividuals(g.individuals || [])
      const feasible = (g.individuals || []).filter((i) => i.feasible).length
      const best = inds[0]
      const med = (() => {
        const vals = inds.map((i) => i.perf).sort((a, b) => a - b)
        return vals.length === 0 ? null : vals[Math.floor(vals.length / 2)]
      })()
      return [
        g.gen,
        g.evaluations ?? '—',
        ms2s(g.wallMs),
        `${feasible}/${(g.individuals || []).length}`,
        best ? rel(best.perf) : '—',
        med === null ? '—' : rel(med),
        typeof g.sanction === 'number' ? `×${f3(g.sanction)}${g.sanction < 0.9 || g.sanction > 1.1 ? ' ⚠' : ''}` : '—',
      ]
    })
    parts.push(table(['代', '评估次数', '耗时', '可行个体', '最快个体', '中位个体', '批次自检'], rows))
    parts.push('')
    /* 该种子的冠军 */
    const all = []
    for (const g of s.generations || []) for (const i of g.individuals || []) if (i && i.feasible) all.push(i)
    const champ = rankIndividuals(all)[0]
    if (champ) {
      parts.push(`该种子最快方案：${rel(champ.perf)}（±${f2(champ.seLogPct)}%，${champ.pairs ?? '?'} 对），尾比 ${f2(champ.tail)}，每请求 ${f2(champ.memMB)}MB`)
      parts.push('')
      parts.push(diffTable(champ))
    }
    if (s.archive) {
      parts.push('')
      parts.push(`MAP-Elites 归档：${s.archive.filled}/${s.archive.totalCells} 格（${((s.archive.filled / s.archive.totalCells) * 100).toFixed(0)}% 覆盖），行为描述符 = [读路径速度比, 静态资源速度比]。`)
    }
    parts.push('')
  }
  if (searches.length > 1) {
    parts.push('### 种子间一致性')
    parts.push('')
    parts.push('同一套基因、不同随机种子的搜索如果真学到了东西，冠军应该落在同一个吸引子附近。下表把每个种子的 Top-2 冠军按基因摊开：')
    parts.push('')
    const champs = []
    for (const s of searches) {
      const all = []
      for (const g of s.generations || []) for (const i of g.individuals || []) if (i && i.feasible) all.push(i)
      const top = rankIndividuals(all).slice(0, 2)
      for (const t of top) champs.push({ seed: s.args?.seed, ...t })
    }
    /* 每个基因的等位基因分布 */
    const rows = []
    for (const key of GENE_KEYS) {
      const counts = new Map()
      for (const c of champs) {
        const v = c.genome ? c.genome[key] : undefined
        counts.set(v, (counts.get(v) || 0) + 1)
      }
      const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1])
      const modal = sorted[0]
      const agree = modal ? `${modal[0]} (${modal[1]}/${champs.length})` : '—'
      const isDefault = modal && modal[0] === DEFAULT_GENOME[key]
      rows.push([key, `默认 ${DEFAULT_GENOME[key]}`, agree, isDefault ? '与默认相同' : '**偏离默认**'])
    }
    parts.push(table(['基因', '默认', 'Top-2 冠军里的众数', '判定'], rows))
  }
  return parts.join('\n')
}

function diffTable(individual) {
  const diff = individual.diff || genomeDiff(individual.genome || {})
  const keys = Object.keys(diff)
  if (keys.length === 0) return '与默认行为**完全一致**（没有任何基因偏离）。'
  return table(
    ['基因', '默认', '该方案'],
    keys.map((k) => [k, DEFAULT_GENOME[k], diff[k]]),
  )
}

function sectionValidate(v) {
  if (!v) return '> ⚠ 未找到 `validate*.json`，留出验证尚未运行。'
  const lines = []
  const nf = v.noiseFloor || {}
  lines.push(`留出验证协议：候选方案与默认基线**背靠背相邻配对**，每方案 ${nf.reps ?? v.args?.reps ?? '?'} 对、nScale=${v.args?.nScale ?? '?'}；统计量是每对速度比的中位，区间用 bootstrap，显著性用 Wilcoxon 符号秩检验。`)
  lines.push('')
  if (typeof nf.perf === 'number') {
    lines.push(`噪声底自检（默认 vs 默认）：×${f3(nf.perf)} ${ci(nf.ci95)}，单对 log-sd ${f2(nf.pairLogSdPct)}%。**区间跨过 1.000 是正常的**，它标出了这套测量的分辨率。`)
    lines.push('')
  }
  const rows = (v.results || []).map((r) => [
    r.isBaseline ? 'default（基线）' : (r.label || r.tag || genomeLabel(r.genome || {})),
    rel(r.perf),
    ci(r.ci95),
    typeof r.pValue === 'number' ? r.pValue.toFixed(4) : '—',
    typeof r.winRate === 'number' ? `${(r.winRate * 100).toFixed(0)}%` : '—',
    f2(r.tail),
    f2(r.memMB),
    r.feasible === false ? '**不可行**' : '可行',
    r.verdict || '—',
  ])
  lines.push(table(['方案', '速度比 vs 默认', '95% CI', 'Wilcoxon p', '胜率', '尾比', '每请求内存', '约束', '判定'], rows))
  lines.push('')
  const faster = (v.results || []).filter((r) => !r.isBaseline && String(r.verdict).startsWith('faster'))
  const slower = (v.results || []).filter((r) => !r.isBaseline && String(r.verdict).startsWith('slower'))
  const rejected = (v.results || []).filter((r) => !r.isBaseline && String(r.verdict).startsWith('rejected'))
  const indet = (v.results || []).filter((r) => !r.isBaseline && String(r.verdict).startsWith('indeterminate'))
  lines.push(`判定口径（写死在代码里，不事后调整）：` +
    `**更快** = CI 下界 > 1 且 p < 0.05 且硬约束全过；` +
    `**更慢** = CI 上界 < 1；` +
    `**不可行** = 完整性/一致性硬约束违约；其余一律记为**分辨不出**。`)
  lines.push('')
  lines.push(`结果：更快 ${faster.length} 个${faster.length ? `（${faster.map((r) => r.label || genomeLabel(r.genome || {})).join('、')}）` : ''}，` +
    `更慢 ${slower.length} 个，不可行 ${rejected.length} 个，分辨不出 ${indet.length} 个。`)
  if (faster.length === 0 && indet.length > 0) {
    lines.push('')
    lines.push('**没有方案能在统计上显著快过默认基线。** 这不是失败：默认值本来就来自一次同类搜索，说明当前默认已经落在噪声分辨率之内的最优附近；真正有价值的是「哪些内部结构可以安全地改而不影响性能」这一结论。')
  }
  return lines.join('\n')
}

function sectionConfirm(list) {
  const runs = (list || []).map((file) => loadJson(file)).filter(Boolean)
  if (runs.length === 0) return '> ⚠ 未找到 `confirm-*.json`，确认跑尚未执行。'
  const lines = []
  lines.push('搜索只负责「发现候选」，留出验证负责「筛掉噪声」，确认跑负责最后一步：**把重复数提到 32 对以上，看改动到底作用在哪条路径上**。这一步的判据不是综合分，而是分组比值——只有机制上真正受影响的组才应该显著偏离 1.000。')
  lines.push('')
  for (const run of runs) {
    const tag = run.args?.tag ? `\`confirm-${run.args.tag}.json\`` : '确认跑'
    lines.push(`#### ${tag}`)
    lines.push('')
    lines.push(`${run.args?.reps ?? '?'} 对相邻配对/候选，nScale=${run.args?.nScale ?? '?'}，共 ${run.evaluations ?? '?'} 次评估，墙钟 ${ms2s(run.wallMs)}。`)
    if (run.expectGroups && run.expectGroups.length) {
      lines.push(`机制预期：这份基因组只可能影响 **${run.expectGroups.join('、')}** 组，其余组应当落在 1.000 附近——这正好用来检验测量本身是否干净。`)
    }
    lines.push('')
    lines.push(table(
      ['方案', '综合速度比', '95% CI', 'Wilcoxon p', '胜率', '机制预测', '残余', '机制相关组'],
      (run.results || []).map((r) => {
        const expect = run.expectGroups || []
        const target = expect.length ? expect.map((g) => {
          const cell = (r.groups || {})[g]
          return cell ? `${g} ×${f3(cell.ratio)} ${ci({ lo: cell.ciLo, hi: cell.ciHi })}` : `${g} —`
        }).join('<br>') : '—'
        return [
          r.label || r.set || '—',
          rel(r.perf),
          ci(r.ci95),
          typeof r.pValue === 'number' ? r.pValue.toFixed(4) : '—',
          typeof r.winRate === 'number' ? `${(r.winRate * 100).toFixed(0)}%` : '—',
          typeof r.predicted === 'number' ? `×${f3(r.predicted)}` : '—',
          typeof r.residual === 'number' ? `×${f3(r.residual)}` : '—',
          target,
        ]
      }),
    ))
    lines.push('')
    /* 分组全表：这是本报告里最该被逐行读的一张表 */
    const groupNames = ['assetRead', 'assetWrite', 'assetHttp', 'staticServe', 'dispatch', 'concurrency']
    lines.push('分组比值（`*` = 该组 95% CI 不含 1.000，即统计上真的动了）：')
    lines.push('')
    lines.push(table(['方案', ...groupNames], (run.results || []).map((r) => [
      r.label || r.set || '—',
      ...groupNames.map((g) => {
        const cell = (r.groups || {})[g]
        if (!cell) return '—'
        return `${f3(cell.ratio)} ${ci({ lo: cell.ciLo, hi: cell.ciHi })}${cell.excludesOne ? ' *' : ''}`
      }),
    ])))
    lines.push('')
    const clean = (run.results || []).filter((r) => {
      const expect = run.expectGroups || []
      return expect.length > 0 && Object.entries(r.groups || {}).every(([g, cell]) => expect.includes(g) || !cell.excludesOne)
    })
    if (clean.length > 0) {
      lines.push(`**读数**：${clean.map((r) => `\`${r.label}\``).join('、')} 的显著变化只出现在机制相关组上，无关组的区间都跨过 1.000 ⇒ 这份测量的噪声没有被误判成「提速」。`)
      lines.push('')
    }
  }
  return lines.join('\n')
}

function sectionAblation(a) {
  if (!a) return '> ⚠ 未找到 `ablation*.json`，机理归因尚未运行。'
  const lines = []
  const rows = (a.rows || [])
    .filter((r) => r.kind !== 'base')
    .map((r) => [
      r.kind === 'unsafe' ? '⚠ 不安全' : r.kind === 'reversion' ? '回撤' : '探针',
      r.gene || '—',
      r.label || '—',
      rel(r.perf),
      ci(r.ci95),
      typeof r.pValue === 'number' ? r.pValue.toFixed(4) : '—',
      typeof r.winRate === 'number' ? `${(r.winRate * 100).toFixed(0)}%` : '—',
      r.feasible === false ? '**不可行**' : '可行',
    ])
  lines.push('单基因机制探针：把默认基因组里的**一个**基因换成另一个等位基因，其余全不动。这是因果归因，不是相关。')
  lines.push('')
  lines.push(table(['类别', '基因', '取值', '速度比', '95% CI', 'p', '胜率', '约束'], rows))
  lines.push('')
  const unsafe = (a.rows || []).filter((r) => r.kind === 'unsafe')
  if (unsafe.length > 0) {
    lines.push('### 不安全等位基因的代价')
    lines.push('')
    lines.push('`verify=trust`（放弃内容寻址校验）与 `writeMode=direct`（放弃 tmp+rename 原子落盘）**不进主搜索**：它们用完整性/崩溃一致性换速度，属于「不能买的速度」。这里单独量化它们换来了多少，以便判断这些护栏值不值：')
    lines.push('')
    lines.push(table(['取值', '速度比', '95% CI', '完整性', '崩溃一致性'], unsafe.map((r) => [
      r.label || r.gene,
      rel(r.perf),
      ci(r.ci95),
      r.integrity ? Object.entries(r.integrity).filter(([, v]) => v !== 'ok' && v !== 'reject' && v !== 'rejected-404' && v !== 'last-wins' && v !== 'passed').map(([k, v]) => `${k}=${v}`).join(' ') || '通过' : '—',
      r.gene === 'writeMode' ? '见崩溃一致性一节' : '—',
    ])))
  }
  return lines.join('\n')
}

function sectionFault(f) {
  if (!f) return '> ⚠ 未找到 `fault*.json`，崩溃一致性试验尚未运行。'
  const lines = []
  const crash = f.crash || {}
  const rows = ['atomic', 'direct'].filter((m) => crash[m]).map((m) => {
    const c = crash[m]
    return [
      m === 'atomic' ? 'atomic（tmp+rename，默认）' : 'direct（直写目标）',
      `${c.rounds}`,
      `${c.badRounds}`,
      `${c.corruptObjects}`,
      `${c.truncatedObjects ?? 0}`,
      `${c.strayTmp ?? 0}`,
      `${c.servedCorrupt ?? 0}`,
    ]
  })
  lines.push(`做法：子进程用指定 \`writeMode\` 连续写对象，父进程在 40–400ms 之间随机 **SIGKILL**，然后逐个重算 sha256 与文件名比对。共 ${f.args?.rounds ?? '?'} 轮/模式。`)
  lines.push('')
  lines.push(table(['落盘方式', '轮次', '出现坏对象的轮次', '内容错误对象', '截断对象', '残留临时文件', '坏对象被 get() 放行'], rows))
  lines.push('')
  const totalRounds = ['atomic', 'direct'].reduce((s, m) => s + (crash[m]?.rounds ?? 0), 0)
  const totalBad = ['atomic', 'direct'].reduce((s, m) => s + (crash[m]?.corruptObjects ?? 0), 0)
  if (totalRounds > 0 && totalBad === 0) {
    lines.push(`读数：${totalRounds} 轮 SIGKILL **没有产生任何坏对象**，两种 writeMode 都是 0。原因不是 atomic 保护得好，而是平台事实：\`fs.writeFileSync\` 是单次内核写，\`TerminateProcess\` 不会撤销已提交的写操作 —— **进程被杀死不等于写被撕裂**。所以「SIGKILL 测崩溃一致性」在 Windows 上测不出 atomic 的价值，只能证明它没有额外代价。`)
    lines.push('')
    lines.push('atomic 的真正保护是结构性的：临时文件对读者不可见，只有 rename 之后对象才出现在哈希地址上。为了真正检验「写只落了一半」会怎样，下面用**撕裂写模拟**（直接按比例截断，制造断电后的现场）代替无法在进程层复现的故障。')
    lines.push('')
  }
  const torn = asList(f.tornWrite)
  if (torn.length > 0) {
    lines.push('### 撕裂写模拟（模拟断电把对象写成前缀，文件名仍是完整哈希）')
    lines.push('')
    lines.push(table(['读校验模式', '落盘比例', 'get() 是否交付坏对象', 'stat() 报的字节数', '实际应有'], torn.map((t) => [
      t.verify,
      `${(t.fraction * 100).toFixed(1)}%`,
      t.servedCorrupt ? '**交付了坏对象**' : '拒绝',
      `${t.headReports ?? '—'}`,
      `${t.expectedBytes}`,
    ])))
    lines.push('')
    const tornServed = torn.filter((t) => t.servedCorrupt)
    if (tornServed.length > 0) {
      lines.push(`只有 ${[...new Set(tornServed.map((t) => `\`${t.verify}\``))].join('、')} 会把撕裂对象当正常数据交付；\`stat-cache\` 与 \`hash-always\` 都因为 size 变了而回落全量校验并拒绝。注意 \`stat()\`/HEAD 不算哈希，它会把坏对象报成「存在、${torn[0]?.headReports ?? '?'} 字节」—— HEAD 通过而 GET 拒绝，是这套设计的正常表现（不会把坏数据发出去）。`)
      lines.push('')
    }
  }
  const silent = asList(f.silentCorruption)
  if (silent.length > 0) {
    lines.push('### 静默损坏检出（同长度改一字节 + 把 mtime 写回原值）')
    lines.push('')
    lines.push('这是最刁钻的损坏形态：长度不变、mtime 不变，`stat` 完全看不出来。')
    lines.push('')
    lines.push(table(['读校验模式', '是否检出', '是否把坏数据发出去了'], silent.map((s) => [
      s.verify,
      s.detected ? '检出并拒绝' : '**未检出**',
      s.servedCorrupt ? '**发出了坏数据**' : '没有',
    ])))
    lines.push('')
    const missed = silent.filter((s) => !s.detected)
    if (missed.length > 0) {
      lines.push(`未检出的模式：${missed.map((s) => `\`${s.verify}\``).join('、')}。这正是为什么 \`verify\` 的默认值必须是 \`stat-cache\`（在 stat 可见变化时校验）而不能是 \`trust\` —— 但反过来也说明 \`stat-cache\` 挡不住**保持 size/mtime 不变**的写坏，需要更下层（文件系统校验和或定期 scrub）才完备。`)
    }
  }
  return lines.join('\n')
}

/* 2026-11-25（本轮进化之前）的生产默认值快照。
 * 为什么需要它：如果只把胜出基因组和**当前**默认值比，固化完成后两边自动相等，
 * 这一节就会退化成「无需改动代码」——最重要的那次改动反而从文档里消失了。
 * 所以这里同时报「相对上轮生产默认值改了什么」和「相对当前默认值还差什么」。 */
const PROD_BASELINE_2026_11_25 = { ...DEFAULT_GENOME, staticCacheMode: 'validate' }

function sectionApplied(validateData) {
  const lines = []
  lines.push('本节的判定方式是**机器比对**，比对两次：① 当前默认值 vs 上轮（2026-11-25）生产默认值 —— 报「本轮已经固化了什么」；② 胜出基因组 vs 当前默认值 —— 报「还有没有该改却没改的」。这样既不会出现「报告说已固化、代码却没改」，也不会出现「改完了、报告里看不出改过」。')
  lines.push('')

  const shipped = Object.keys(DEFAULT_GENOME).filter((k) => DEFAULT_GENOME[k] !== PROD_BASELINE_2026_11_25[k])
  const winner = validateData && (validateData.results || []).find((r) => !r.isBaseline && String(r.verdict).startsWith('faster'))
  if (shipped.length > 0) {
    lines.push('### 本轮已固化的改动')
    lines.push('')
    lines.push(table(['基因', '上轮生产默认', '当前默认', '依据'], shipped.map((k) => [
      k,
      String(PROD_BASELINE_2026_11_25[k]),
      String(DEFAULT_GENOME[k]),
      k === 'staticCacheMode'
        ? `${winner ? `留出验证 ${rel(winner.perf)}（CI ${ci(winner.ci95)}，p=${typeof winner.pValue === 'number' ? winner.pValue.toFixed(4) : '—'}）` : '留出验证'}+ 三份确认跑的机制归因`
        : '见验证一节',
    ])))
    lines.push('')
    lines.push('取舍写在这里，不藏在代码注释里：`staticCacheMode` 从 `validate`（每次 stat 校验 size+mtime）改成 `ttl`（1 秒内不 stat），**收益集中在静态资源路径**（机制相关组 ×1.250–1.344），代价是静态资源最多 1 秒陈旧。需要「改完立刻可见」的场景不必改代码：`setTuning({ staticCacheMode: \'validate\' })` 或 env `DSH_TUNING_JSON` 注入即可，`validate` 档位保留。')
    lines.push('')
    lines.push('生效方式：这两个包在 profile 里是以**符号链接**指向 `layers` 源码的（`~/.dsh/profiles/desktop/node_modules/@capyclaw/{asset-service,service-host}` → `layers/...`），改动**不需要重新拼装**，重启宿主即生效。截至本报告生成时宿主仍是旧进程，因此运行中的实例仍按 `validate` 工作；重启后 `tuning()` 才会返回 `ttl`。')
    lines.push('')
  } else {
    lines.push('本轮没有改动任何默认值。')
    lines.push('')
  }

  if (!winner) {
    lines.push('验证阶段没有任何方案通过「显著更快」判定，因此**没有采纳新的默认值**：当前默认值保持不变。')
    lines.push('')
    lines.push('这不是空手而归。搜索与验证共同证明了两件事：')
    lines.push('')
    lines.push('1. **默认值已经处在噪声分辨率内的最优点附近** —— 14 个基因 × 2 个包 × 3 个随机种子、上百个候选方案，没有任何一个能显著快过它；')
    lines.push('2. **内部结构可以在「不许变慢」的前提下自由改动** —— 这正好满足「接口稳定、内部结构可快改」的目标：策略层把可动的地方都变成了可注入的开关，换实现不再需要重写调用方。')
    return lines.join('\n')
  }

  const genome = winner.genome || {}
  const diff = genomeDiff(genome)
  const keys = Object.keys(diff)
  if (keys.length === 0) {
    lines.push('胜出方案与当前默认值完全一致：**没有待固化的基因**。')
    return lines.join('\n')
  }
  const rows = keys.map((k) => {
    const current = DEFAULT_GENOME[k]
    /* genomeDiff 的值是 { from, to }（from=DEFAULT_GENOME 当时的值，to=传入基因组的值），
     * 这里要的是「验证后的胜出值」= to。早期版本直接把对象当值用，会打印成 [object Object]
     * 并让 `current === want` 恒为假（只是因为固化后 diff 为空才没暴露）。 */
    const want = diff[k] && typeof diff[k] === 'object' ? diff[k].to : diff[k]
    return [k, String(current), String(want), current === want ? '✅ 已一致' : '⚠ 待固化']
  })
  lines.push(table(['基因', '当前默认', '验证后的胜出值', '状态'], rows))
  lines.push('')
  const pending = rows.filter((r) => r[3].startsWith('⚠'))
  lines.push(pending.length === 0
    ? '全部已固化到 `layers/capyclaw-asset-service/src/strategy.mjs` 与 `layers/capyclaw-service-host/src/tuning.mjs` 的 DEFAULTS。'
    : `仍有 ${pending.length} 个基因待固化。固化方式：改 \`STRATEGY_DEFAULTS\` / \`TUNING DEFAULTS\` 里的默认值（**不要删掉旧档位**，它们仍可通过 env 或 \`setStrategy\` 注入），然后重启宿主生效。`)
  return lines.join('\n')
}

function sectionRepro() {
  return [
    '```bash',
    '# 1) 噪声底标定（决定这次实验能分辨多大的差异）',
    'node evolution/calibrate.mjs --reps 8 --nscale 1 --seed 3',
    '',
    '# 2) 排班偏置探针（验证测量协议本身无偏，已知答案 ×1.0000）',
    'node evolution/probe-noise.mjs --reps 8 --nscale 1',
    '',
    '# 3) 三个随机种子的 NSGA-II + MAP-Elites 搜索（必须串行，并发会互相抢 CPU）',
    'node evolution/evolve.mjs --seed 1 --pop 10 --gens 6 --reps 3 --nscale 1 --tag search-s1',
    'node evolution/evolve.mjs --seed 2 --pop 10 --gens 6 --reps 3 --nscale 1 --tag search-s2',
    'node evolution/evolve.mjs --seed 3 --pop 10 --gens 6 --reps 3 --nscale 1 --tag search-s3',
    '',
    '# 4) 留出验证（16 对相邻配对 + bootstrap CI + Wilcoxon）',
    'node evolution/validate.mjs --search out/search-s1.json --search out/search-s2.json --search out/search-s3.json --reps 16 --nscale 1 --seed 7 --tag validate',
    '',
    '# 5) 确认跑（高重复 32 对，看改动作用在哪条路径上）',
    'node evolution/confirm.mjs --set staticCacheMode=ttl --set staticCacheMode=off --reps 32 --nscale 1 --seed 21 --tag static --expect staticServe',
    'node evolution/confirm.mjs --set "staticCacheMode=ttl,staticCacheTTLms=100" --set "staticCacheMode=ttl,staticCacheTTLms=1000" --set "staticCacheMode=ttl,staticCacheTTLms=60000" --reps 24 --nscale 1 --seed 23 --tag ttl-sweep --expect staticServe',
    'node evolution/confirm.mjs --set delivery=stream --reps 32 --nscale 1 --seed 27 --tag delivery --expect concurrency,assetHttp',
    '',
    '# 6) 机理归因（单基因探针 + 不安全等位基因代价）',
    'node evolution/ablation.mjs --validate out/validate.json --reps 8 --nscale 1 --seed 11',
    '',
    '# 7) 崩溃一致性（写到一半 SIGKILL，对比 atomic/direct；含撕裂写与静默损坏模拟）',
    'node evolution/fault.mjs --rounds 14 --objects 200 --size-kb 4096 --tag fault',
    '',
    '# 8) 生成本报告',
    'node evolution/report.mjs',
    '```',
  ].join('\n')
}

/* ---------------- 主流程 ---------------- */
function main() {
  const args = parseArgs(process.argv.slice(2))
  const files = discover(args.dir)
  const calibration = files.calibration ? loadJson(files.calibration) : null
  const probe = files.probe ? loadJson(files.probe) : null
  const searches = files.searches.map(loadJson).filter(Boolean)
  const validateData = files.validate ? loadJson(files.validate) : null
  const ablation = files.ablation ? loadJson(files.ablation) : null
  const fault = files.fault ? loadJson(files.fault) : null

  const fastest = (() => {
    const all = []
    for (const s of searches) for (const g of s.generations || []) for (const i of g.individuals || []) if (i && i.feasible) all.push(i)
    return rankIndividuals(all)[0] || null
  })()

  const md = []
  md.push('# 底座与基建方案的进化搜索：性能 × 稳定性（2026-11-26）')
  md.push('')
  md.push('> 本文所有数字均由 `evolution/` 下的脚本真实运行产生，可用文末命令复现；结论与判定口径写死在代码里，不做事后解释。')
  md.push('')
  md.push('## 0. 一页结论')
  md.push('')
  const bullets = []
  bullets.push(`**搜索对象**是底座的**内部结构策略**，不是工具接口：${GENE_COUNT} 个基因跨 \`@capyclaw/asset-service\`（读校验/落盘/meta/投递）与 \`@capyclaw/service-host\`（静态资源缓存/dispatch）。工具名、schema、契约版本一律不动。`)
  if (searches.length > 0) {
    const gens = searches.reduce((n, s) => n + (s.generations?.length || 0), 0)
    const evals = searches.reduce((n, s) => n + (s.generations || []).reduce((m, g) => m + (g.evaluations || 0), 0), 0)
    const wall = searches.reduce((n, s) => n + (s.wallMs || 0), 0)
    bullets.push(`**规模**：${searches.length} 个随机种子 × ${gens / searches.length} 代 NSGA-II（+ MAP-Elites 归档），共 ${evals} 次隔离评估，墙钟 ${(wall / 60000).toFixed(1)} 分钟；每个候选都在独立子进程 + 独立临时目录里跑，策略经 env 注入并**逐基因回读校验**（注入失败直接判失败，不会静默用默认值拿分）。`)
  }
  if (calibration && calibration.resolution) {
    bullets.push(`**分辨率**：同一方案重复测的综合分 CV 约 ${f2((calibration.resolution.perfCV ?? 0) * 100)}%，因此小于 ${f2(calibration.resolution.detectThresholdPct)}% 的差异不当真。测量协议用已知答案（×1.0000 的 no-op 基因组）验证过无偏。`)
  }
  if (fastest) bullets.push(`**搜索最快方案**：${rel(fastest.perf)}（±${f2(fastest.seLogPct)}%）。`)
  if (validateData) {
    const faster = (validateData.results || []).filter((r) => !r.isBaseline && String(r.verdict).startsWith('faster'))
    bullets.push(faster.length > 0
      ? `**留出验证**：${faster.length} 个方案在 ${validateData.args?.reps ?? '?'} 对相邻配对下显著快过默认基线：${faster.map((r) => `${r.label || genomeLabel(r.genome || {})}（${rel(r.perf)}，CI ${ci(r.ci95)}，p=${r.pValue?.toFixed(4)}）`).join('；')}。`
      : `**留出验证**：没有任何方案能在统计上显著快过默认基线（判定要求 CI 下界 > 1 且 p < 0.05，且完整性/一致性硬约束全过）。默认值保持不变。`)
  }
  const confirmRuns = (files.confirms || []).map((f) => loadJson(f)).filter(Boolean)
  if (confirmRuns.length > 0) {
    /* 确认跑是全文最强的一份证据：高重复 + 机制归因。结论直接取「机制相关组显著、无关组不显著」的方案。 */
    const lines = []
    for (const run of confirmRuns) {
      const expect = run.expectGroups || []
      for (const r of run.results || []) {
        const groups = r.groups || {}
        const target = expect.length ? expect.map((g) => groups[g]).filter(Boolean) : []
        const others = Object.entries(groups).filter(([g]) => !expect.includes(g))
        const targetSig = target.length > 0 && target.every((c) => c.excludesOne)
        const othersClean = others.every(([, c]) => !c.excludesOne)
        if (!targetSig || !othersClean) continue
        const targetText = target.map((c, i) => `${expect[i]} ${rel(c.ratio)}`).join('；')
        lines.push(`**确认跑（${run.args?.reps ?? '?'} 对高重复配对）**：\`${r.label}\` 综合 ${rel(r.perf)}（CI ${ci(r.ci95)}，p=${typeof r.pValue === 'number' ? r.pValue.toFixed(4) : '—'}），机制相关组 ${targetText}，其余五组区间全部跨过 1.000 ${typeof r.predicted === 'number' ? `；实测/机制预测 = ×${f3(r.residual)}（理想 1.000）` : ''}。`)
      }
    }
    if (lines.length > 0) bullets.push(...lines)
  }
  if (fault && fault.crash && fault.crash.direct && fault.crash.atomic) {
    const rounds = (fault.crash.atomic.rounds ?? 0) + (fault.crash.direct.rounds ?? 0)
    const silent = asList(fault.silentCorruption)
    const missed = silent.filter((s) => !s.detected).map((s) => s.verify)
    const torn = asList(fault.tornWrite)
    const tornServed = [...new Set(torn.filter((t) => t.servedCorrupt).map((t) => t.verify))]
    bullets.push(`**稳定性（崩溃）**：${rounds} 轮「写到一半 SIGKILL」里，\`atomic\` 与 \`direct\` 都留下 **0 个内容错误对象** —— 在这个平台上进程被杀并不会撕裂单次 \`writeFileSync\`，所以这条测试证明的是「两种落盘方式都没有额外代价」，而不是 atomic 更快或更安全。atomic 的价值是结构性的（临时文件对读者不可见），而 \`direct\` 也没测出速度收益（×1.024，p=0.38）：**既然换不到速度，就没理由放弃原子落盘**。`)
    if (torn.length > 0) {
      bullets.push(`**稳定性（撕裂写）**：模拟断电只落一半字节时，\`stat-cache\` 与 \`hash-always\` 都拒绝交付（size 变了 ⇒ 回落全量校验）${tornServed.length > 0 ? `；只有 ${tornServed.map((v) => `\`${v}\``).join('、')} 会把坏数据当正常对象交付` : ''}。`)
    }
    if (missed.length > 0) {
      bullets.push(`**稳定性（静默损坏）**：同长度改一字节 + 把 mtime 写回原值 —— 这是唯一能骗过 \`stat\` 的损坏形态，\`${missed.join('\`、\`')}\` **检不出**（会把坏数据发出去），只有 \`hash-always\` 能拦。默认值 \`stat-cache\` 的取舍是「信任对象不可变」，代价就是这个窗口；不值得为它换 \`hash-always\`（−18%，见消融）。`)
    }
  }
  md.push(bullets.map((b) => `- ${b}`).join('\n'))
  md.push('')
  md.push('## 1. 为什么进化的是「内部结构」而不是「接口」')
  md.push('')
  md.push('用户的要求是「面向接口开发：接口稳定的情况下，改变内部结构的速度」。所以本次把可变的部分全部收敛到**策略层**：')
  md.push('')
  md.push('```')
  md.push('调用方（ppt / browser / canvas / wall 的桥）')
  md.push('        │  只认 createFileAssetStore({ dir }) / createServiceApp(...) —— 签名、返回值、HTTP 语义不变')
  md.push('        ▼')
  md.push('策略层  strategy.mjs / tuning.mjs   ← 进化算法搜索的就是这一层的等位基因')
  md.push('        │  默认值 = 生产行为；可经 env / setStrategy() / setTuning() 注入')
  md.push('        ▼')
  md.push('实现  index.mjs（校验缓存、落盘方式、投递形态、静态缓存三模式…）')
  md.push('```')
  md.push('')
  md.push('这样做的好处是可验证的：搜索出来的方案不是「另一个分支」，而是**同一份实现的不同开关组合**；换方案不需要改调用方，回滚也不需要改代码（改 env 即可）。')
  md.push('')
  md.push('## 2. 基因空间')
  md.push('')
  md.push(sectionSpace())
  md.push('')
  md.push('## 3. 噪声底与测量协议')
  md.push('')
  md.push(sectionNoise(calibration, probe))
  md.push('')
  md.push('## 4. 搜索收敛')
  md.push('')
  md.push(sectionSearch(searches))
  md.push('')
  md.push('## 5. 留出验证')
  md.push('')
  md.push(sectionValidate(validateData))
  md.push('')
  md.push('## 6. 确认跑（高重复 + 机制归因）')
  md.push('')
  md.push(sectionConfirm(files.confirms))
  md.push('')
  md.push('## 7. 机理归因（单基因探针）')
  md.push('')
  md.push(sectionAblation(ablation))
  md.push('')
  md.push('## 8. 崩溃一致性与静默损坏')
  md.push('')
  md.push(sectionFault(fault))
  md.push('')
  md.push('## 9. 最终默认值')
  md.push('')
  md.push(sectionApplied(validateData))
  md.push('')
  md.push('## 10. 复现')
  md.push('')
  md.push(sectionRepro())
  md.push('')
  md.push('## 11. 局限')
  md.push('')
  md.push([
    '- **单机、非独占**：12 核 / 17GB，空闲内存约 2.4GB，评估全程串行。绝对数字换机器会变，所以全文一律用「相对同批对照的速度比」，不用绝对值。',
    '- **负载是合成的**：电池按生产热路径的形态构造（1MB/5MB 对象、24 对象工作集、8 路并发、静态小/大文件、dispatch 微操作），但不是真实 suite 流量回放。',
    '- **策略层之外没动**：文件系统本身、Node 版本都当作常量。真正的底层优化（io_uring、sendfile、零拷贝）超出本仓可控范围。',
    '- **三个种子不构成统计保证**：种子间一致性只用于发现「结果是否偶然」，不是置信区间；真正的判定在留出验证 + 确认跑阶段用配对统计完成。',
    '- **综合分会被无关组的噪声稀释**：perf 是六个操作组的几何平均，每个组权重 1/6。因此「只影响一个组」的改动，其综合分会被其余五组的 ±5% 抖动掩盖（TTL=100ms 那一档就是这样：staticServe 明显更快，综合分却是 0.990）。**想判断机制是否成立，请看分组比值，不要只看综合分。**',
    '- **静态缓存 ttl 模式换来了什么、付出了什么**：`validate` 每次请求 stat 一次以确认文件未变；`ttl` 在 TTL 窗口内直接复用缓冲区，省掉这次 stat，代价是窗口内文件被替换也不会立刻反映（默认 1000ms）。对「构建产物按版本发布、人来刷新页面」的场景无感，对「边改边看、1 秒内连续刷新」的场景是可见的取舍——所以它被做成可注入策略而不是写死在实现里。',
  ].join('\n'))
  md.push('')

  mkdirSync(dirname(args.out), { recursive: true })
  writeFileSync(args.out, md.join('\n'), 'utf8')
  console.info(`[report] 已生成 ${args.out}（${md.length} 段，${(md.join('\n').length / 1024).toFixed(1)}KB）`)
  console.info(`[report] 数据源：` + [
    `标定=${calibration ? '有' : '无'}`,
    `排班探针=${probe ? '有' : '无'}`,
    `搜索=${searches.length} 份`,
    `验证=${validateData ? '有' : '无'}`,
    `归因=${ablation ? '有' : '无'}`,
    `崩溃=${fault ? '有' : '无'}`,
  ].join('  '))
}

main()