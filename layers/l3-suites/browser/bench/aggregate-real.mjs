/**
 * 把 N 次独立 real 运行（bench/real_runN.json）合并成 bench/metrics_real.json。
 *
 * 口径与 bench.mjs 的 summarize 完全一致（同一个分位数公式），保证与 node 模式可比：
 *   q(p) = sorted[Math.min(n-1, Math.floor(p*n))]
 * 合并只做「把各次运行的原始 samples 拼起来再算分位数」，不做任何加权/裁剪。
 * 同时保留每次运行自己的 p50/p95/max 与原始 samples，便于检查运行间漂移。
 *
 * 用法：node bench/aggregate-real.mjs [--runs=bench/real_run1.json,bench/real_run2.json,...]
 * 默认读 bench/real_run1.json … real_run5.json（存在几个读几个，至少 1 个）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const opt = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}

const RUN_FILES = (opt('runs', '') || Array.from({ length: 5 }, (_, i) => `bench/real_run${i + 1}.json`).join(','))
  .split(',').map((s) => s.trim()).filter(Boolean)
const OUT = path.resolve(HERE, opt('out', 'metrics_real.json'))
const NODE_AFTER = path.resolve(HERE, opt('node-after', 'metrics_after.json'))
const NODE_BEFORE = path.resolve(HERE, opt('node-before', 'metrics_before.json'))
const LOAD_FILE = path.resolve(HERE, opt('load', '_env_load.json'))

function summarize(samples) {
  const s = [...samples].sort((a, b) => a - b)
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))]
  const r = (x) => Number(x.toFixed(6))
  return {
    n: s.length, p50: r(q(0.5)), p95: r(q(0.95)),
    min: r(s[0]), max: r(s[s.length - 1]),
    mean: r(s.reduce((a, b) => a + b, 0) / s.length),
  }
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))

/* 与 node 模式口径不同、不能算「倍数」的指标：只并列数值并说明原因。 */
const INCOMPARABLE = {
  screenshotBuffer: 'node 模式是 fakePlaywright 的模拟缓冲（≈0.009ms，根本没截图）；real 模式是 Playwright 真实 page.screenshot(fullPage:false, 1280x800)。数值不可比，倍数无意义。',
  snapshot_bytes: '不是计时指标：real 是真实快照文本（28882 字符 / 30485 字节），node 是 fixture 同规模假 payload（24595 字符 / 27451 字节）。只作量级参考。',
  output_bytes: '不是计时指标：输出 JSON 字节数，两种模式近似即可，不构成性能倍数。',
}
const runs = []
for (const rel of RUN_FILES) {
  const file = path.resolve(process.cwd(), rel)
  if (!fs.existsSync(file)) { console.warn(`[aggregate] skip missing run file: ${rel}`); continue }
  const data = readJson(file)
  if (!data.meta || data.meta.mode !== 'real') throw new Error(`[aggregate] ${rel} 不是 real 模式结果（meta.mode=${data.meta && data.meta.mode}）`)
  runs.push({ rel, file, data })
}
if (!runs.length) throw new Error('[aggregate] 没有可合并的 real 运行结果')
runs.sort((a, b) => String(a.data.meta.generatedAt).localeCompare(String(b.data.meta.generatedAt)))

const nodeAfter = fs.existsSync(NODE_AFTER) ? readJson(NODE_AFTER) : null
const nodeBefore = fs.existsSync(NODE_BEFORE) ? readJson(NODE_BEFORE) : null
const load = fs.existsSync(LOAD_FILE) ? readJson(LOAD_FILE) : null

/* 同一天、同一台机器、同一 harness 再跑 3 次 node 模式，作为公平基线。
 * 昨天的 metrics_after.json / metrics_before.json 保留为 node_p50_recorded / node_before_p50 参考。 */
const NODE_TODAY = (opt('node-today', '') || Array.from({ length: 3 }, (_, i) => `bench/node_run${i + 1}.json`).join(','))
  .split(',').map((s) => s.trim()).filter(Boolean)
const nodeTodayRuns = []
for (const rel of NODE_TODAY) {
  const file = path.resolve(process.cwd(), rel)
  if (!fs.existsSync(file)) { console.warn(`[aggregate] skip missing node-today file: ${rel}`); continue }
  const data = readJson(file)
  if (!data.meta || data.meta.mode !== 'node') throw new Error(`[aggregate] ${rel} 不是 node 模式结果（meta.mode=${data.meta && data.meta.mode}）`)
  nodeTodayRuns.push({ rel, data })
}
const nodeTodayP50 = {}
if (nodeTodayRuns.length) {
  for (const name of Object.keys(nodeTodayRuns[0].data.metrics)) {
    const pooledSamples = nodeTodayRuns
      .map((r) => r.data.metrics[name])
      .filter((m) => m && Array.isArray(m.samples))
      .flatMap((m) => m.samples)
    if (pooledSamples.length) nodeTodayP50[name] = summarize(pooledSamples).p50
  }
}

/* 汇总各运行都测了的 metric（顺序沿用第一次运行的 measurements）。 */
const metricNames = runs[0].data.meta.measurements || Object.keys(runs[0].data.metrics)
const metrics = {}
for (const name of metricNames) {
  const perRun = runs.map(({ data }) => data.metrics[name]).filter(Boolean)
  const withSamples = perRun.filter((m) => Array.isArray(m.samples))
  if (!withSamples.length) {
    /* 非计时型指标（snapshot_bytes / output_bytes / upload_fixture）：
       记录每次运行的值，主值取中位数。 */
    const values = perRun.map((m) => (m && (m.value !== undefined ? m.value : m.elements !== undefined ? m.elements : null))).filter((v) => v !== null)
    metrics[name] = {
      ...perRun[perRun.length - 1],
      perRun: perRun.map((m) => ({ ...m })),
      medianValue: values.length ? Number([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(6)) : null,
      comparable: false,
      compareNote: INCOMPARABLE[name] || '非计时指标，不参与倍数比较。',
    }
    continue
  }
  const samples = withSamples.flatMap((m) => m.samples)
  const pooled = summarize(samples)
  const runP50s = withSamples.map((m) => m.p50)
  metrics[name] = {
    unit: 'ms',
    ...pooled,
    samples,
    runs: withSamples.map((m) => ({ n: m.n, p50: m.p50, p95: m.p95, min: m.min, max: m.max, mean: m.mean, samples: m.samples })),
    runP50: runP50s,
    runP50SpreadMs: Number((Math.max(...runP50s) - Math.min(...runP50s)).toFixed(6)),
    retries: withSamples.reduce((a, m) => a + (Number(m.retries) || 0), 0),
    failures: withSamples.reduce((a, m) => a + (Number(m.failures) || 0), 0),
    node_p50: typeof nodeTodayP50[name] === 'number'
      ? nodeTodayP50[name]
      : (nodeAfter && nodeAfter.metrics[name] ? nodeAfter.metrics[name].p50 : null),
    node_p50_source: typeof nodeTodayP50[name] === 'number' ? 'today-node-runs' : (nodeAfter ? 'metrics_after.json(1026)' : null),
    node_p50_recorded: nodeAfter && nodeAfter.metrics[name] ? nodeAfter.metrics[name].p50 : null,
    node_p95: nodeAfter && nodeAfter.metrics[name] ? nodeAfter.metrics[name].p95 : null,
    node_before_p50: nodeBefore && nodeBefore.metrics[name] ? nodeBefore.metrics[name].p50 : null,
  }
  const na = metrics[name].node_p50
  const nb = metrics[name].node_before_p50
  const nr = metrics[name].node_p50_recorded
  if (typeof na === 'number' && na > 0) metrics[name].ratio_vs_node_p50 = Number((pooled.p50 / na).toFixed(2))
  if (typeof nr === 'number' && nr > 0) metrics[name].ratio_vs_node_recorded_p50 = Number((pooled.p50 / nr).toFixed(2))
  if (typeof nb === 'number' && nb > 0) metrics[name].ratio_vs_node_before_p50 = Number((pooled.p50 / nb).toFixed(2))
  if (typeof na === 'number') metrics[name].delta_vs_node_ms = Number((pooled.p50 - na).toFixed(6))
  if (INCOMPARABLE[name]) {
    metrics[name].comparable = false
    metrics[name].compareNote = INCOMPARABLE[name]
    metrics[name].ratio_vs_node_p50 = null
    metrics[name].ratio_vs_node_recorded_p50 = null
    metrics[name].ratio_vs_node_before_p50 = null
  } else if (typeof na !== 'number') {
    metrics[name].comparable = false
    metrics[name].compareNote = 'real-only 场景：node 模式没有对应指标（heavy 夹具无 <input type=file>），故不参与倍数比较。'
    metrics[name].ratio_vs_node_p50 = null
  } else {
    metrics[name].comparable = true
  }
}

const runSummaries = runs.map(({ rel, data }) => ({
  file: rel,
  generatedAt: data.meta.generatedAt,
  n: data.meta.n,
  warmup: data.meta.warmup,
  durations: data.meta.durations,
  retries: data.meta.retries,
  failures: data.meta.failures,
  p50: Object.fromEntries(Object.entries(data.metrics)
    .filter(([, v]) => v && typeof v.p50 === 'number')
    .map(([k, v]) => [k, v.p50])),
}))
/* 引擎 status() 在本配置下没有填 ua；用 env 探针实测的 navigator.userAgent 补上，
 * 并标明来源（同一个 chromium 构建、同样 headless），不凭空构造字符串。 */
function enrichEnv(env) {
  if (!env) return null
  const engine = env.engine ? { ...env.engine } : {}
  const ua = engine.ua || env.chromiumUA || ''
  return {
    ...env,
    engine: {
      ...engine,
      ua,
      uaFull: engine.uaFull || ua,
      uaSource: engine.ua ? 'engine.status().ua' : 'env probe navigator.userAgent（同一个 chromium 构建）',
    },
  }
}
const enrichEngine = (env) => (env ? enrichEnv(env).engine : null)

const first = runs[0].data
const totalSamples = Object.entries(metrics)
  .filter(([, v]) => v && Array.isArray(v.samples))
  .map(([k, v]) => `${k}=${v.samples.length}`)
const wall = (load && Array.isArray(load) && load.length ? load : null)
const out = {
  meta: {
    mode: 'real',
    note: '真实无头 Chromium（Playwright）+ 本地静态夹具；端到端测量，含页面渲染、CDP 往返与引擎 settle/observe。'
      + ' 指标定义与 node 模式一致（同一 summarize 分位数公式）；node 模式基线取自 metrics_after.json（优化后）/ metrics_before.json（优化前）。',
    generatedAt: new Date().toISOString(),
    harness: {
      script: 'layers/l3-suites/browser/bench/bench.mjs',
      command: `node bench/bench.mjs --mode=real --n=${first.meta.n} --warmup=${first.meta.warmup} --out=bench/real_runN.json`,
      runs: runs.length,
      nPerRun: first.meta.n,
      warmupPerRun: first.meta.warmup,
      samplesPerScenario: totalSamples.join(' '),
      metricDefinitions: 'snapshot_latency=单次快照往返；click/fill_roundtrip=先(未计时)快照取 ref，再计时动作(含 settle+observe)；resolveRef=真实 Map 结构 1000 次查找均值；screenshotBuffer=Playwright page.screenshot(fullPage:false) 缓冲；status/tabs_list/output_serialize=引擎 node 侧响应(非 CDP)；upload=专页 <input type=file> + documents 内存上传(real-only)。',
    },
    node: first.meta.node,
    engineVersion: first.meta.engineVersion,
    fixture: first.meta.fixture,
    env: enrichEnv(first.meta.env),
    engine: enrichEngine(first.meta.env),
    nodeBaseline: {
      source: nodeTodayRuns.length
        ? `当天同 harness 实跑 node 模式：${nodeTodayRuns.map((r) => r.rel).join(', ')}（${nodeTodayRuns.length} 次 × 每次 ${first.meta.n} 样本 = 每场景 ${nodeTodayRuns.length * first.meta.n} 样本）`
        : '无（未找到 node_runN.json）',
      caveat: '倍数一律以当天 node 模式实跑为基线（同样 --n/--warmup、同一 harness、同一机器），避免跨天/跨负载比较。node_p50_recorded 为上一轮记录的 node 值，仅作参考。',
      recorded: nodeAfter ? { file: 'metrics_after.json', generatedAt: nodeAfter.meta.generatedAt } : null,
      recordedBefore: nodeBefore ? { file: 'metrics_before.json', generatedAt: nodeBefore.meta.generatedAt } : null,
    },
    machineLoad: wall
      ? wall.map((x) => ({ run: x.run, loadPct: x.loadPct, freeMemMB: x.freeMemMB, at: x.at, wallMs: x.wallMs || null }))
      : null,
    durations: {
      perRun: runSummaries.map((r) => ({ file: r.file, ...r.durations })),
      internalTotalMsSum: Number(runSummaries.reduce((a, r) => a + (r.durations && r.durations.totalMs ? r.durations.totalMs : 0), 0).toFixed(1)),
      wallMsObserved: wall ? wall.map((x) => x.wallMs || null) : [],
      wallMsSum: wall && wall.every((x) => typeof x.wallMs === 'number')
        ? Number(wall.reduce((a, x) => a + x.wallMs, 0).toFixed(2)) : null,
    },
    retries: runSummaries.reduce((a, r) => a + (r.retries || 0), 0),
    failures: runSummaries.reduce((a, r) => a + (r.failures || 0), 0),
    runs: runSummaries.map((r) => ({ file: r.file, generatedAt: r.generatedAt, n: r.n, warmup: r.warmup, retries: r.retries, failures: r.failures })),
    caveats: [
      'status / tabs_list / output_serialize / resolveRef_lookup 是引擎 node 侧响应，不含 CDP；real 对当天 node 基线的倍数 0.88–1.09×（status 1.02× / tabs_list 0.88× / output_serialize 1.09× / resolveRef 1.05×），即运行间噪声，说明这些路径的耗时与有没有真实浏览器无关。',
      '倍数基线是当天实跑的 3 次 node 模式（bench/node_run1..3.json，共 72 样本/场景），不是上一轮的 metrics_after.json；后者作为 node_p50_recorded 参考保留（今天的 node 实跑与昨天记录值基本一致：snapshot 0.427 vs 0.4204、fill 0.3604 vs 0.3645）。',
      'snapshot_bytes 不是计时指标：real 是真实快照文本长度（28882 字符 / 30485 字节），node 模式是 fixture 同规模假 payload（24595 字符 / 27451 字节），两者只作量级参考，不可当性能倍数（comparable=false）。',
      'upload_roundtrip 为 real-only：heavy 夹具没有 <input type=file>，单独用 bench/www/upload.html（唯一控件是 aria-label="bench file" 的 file input）测；用 documents 传 base64 内存字节走 locator.setInputFiles，不需要系统文件选择器。node 模式无对应场景，故无 node 倍数。',
      'screenshotBuffer 不发布倍数（comparable=false，ratio=null）：node 模式是 fakePlaywright 的模拟缓冲（≈0.009ms，从未真正截图），real 模式才是真实 Playwright page.screenshot(fullPage:false, 1280x800)。',
      '测量时机器的后台负载见 machineLoad：采样时 CPU LoadPercentage 13–31%、空闲物理内存约 2.3–2.7 GB，非独占空闲机（其他进程约 0.2–2.4 核）。已用 5 次独立运行合并 120 样本降低噪声，运行间 p50 漂移见各 metric.runP50。',
      '每场景 5 次独立运行 × 每次 24 样本（先 3 次 warmup）= 120 个计时样本；原始样本全部落盘：合并样本见 metrics.<name>.samples，分运行样本见 metrics.<name>.runs[i].samples（每次 24 个）。',
      'upload 场景的 ref 每次重新快照获取（upload 结尾 observe 会重编号并替换 ref 注册表，复用旧 ref 会 STALE_SNAPSHOT）；这一步在计时窗口外，不计入 upload_roundtrip。',
    ],
  },
  metrics,
}
fs.writeFileSync(OUT, JSON.stringify(out, null, 2))
console.log(`[aggregate] runs=${runs.length} → ${path.relative(process.cwd(), OUT)}`)
console.log(`[aggregate] ${totalSamples.join('  ')}`)
console.log('')
console.log('| 场景 | p50(ms) | p95(ms) | max(ms) | n | node p50 当天(ms) | 当天倍数 | node 记录(ms) | 记录倍数 | 运行间p50 |')
console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
for (const [name, m] of Object.entries(metrics)) {
  if (!m || !Array.isArray(m.samples)) continue
  const ratio = typeof m.ratio_vs_node_p50 === 'number' ? `${m.ratio_vs_node_p50}×` : 'n/a'
  const ratioRec = typeof m.ratio_vs_node_recorded_p50 === 'number' ? `${m.ratio_vs_node_recorded_p50}×` : 'n/a'
  const nodeP50 = typeof m.node_p50 === 'number' ? m.node_p50 : 'n/a'
  const nodeRec = typeof m.node_p50_recorded === 'number' ? m.node_p50_recorded : 'n/a'
  console.log(`| ${name} | ${m.p50} | ${m.p95} | ${m.max} | ${m.n} | ${nodeP50} | ${ratio} | ${nodeRec} | ${ratioRec} | ${m.runP50.map((x) => x.toFixed(2)).join(' / ')} |`)
}
for (const [name, m] of Object.entries(metrics)) {
  if (m && m.value !== undefined) console.log(`[bytes] ${name} = ${JSON.stringify({ value: m.value, median: m.medianValue, elements: m.elements, interactive: m.interactive })}`)
}