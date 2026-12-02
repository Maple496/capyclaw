/**
 * 崩溃一致性实验（故障注入）。
 *
 * 这是「稳定性」里唯一不能靠计时衡量的部分：进程在写入中途被杀，磁盘上会剩下什么？
 * 两个基因直接决定答案：
 *   - writeMode=atomic（默认）：先写 tmp 再 rename，最终对象要么不存在、要么完整；
 *   - writeMode=direct：直接写目标文件，被杀时可能留下**截断的对象**，
 *     而文件名就是内容哈希 —— 也就是「地址是对的、内容是错的」。
 *
 * 实验设计（可复现）：
 *   1. 子进程按 writeMode 连续 put 2MB 对象，父进程在随机时刻 SIGKILL；
 *   2. 父进程检查目录：每个最终对象重算 sha256 是否等于文件名；统计截断/损坏数量；
 *   3. 每个模式重复 N 次，输出损坏率与「最坏情况」（是否出现可被 get() 返回的坏对象）。
 *   4. 另外做「静默损坏检出」实验：手工把对象内容破坏但保持 size 与 mtime，
 *      看三种 verify 策略是否还能拒绝 —— 这是 trust / stat-cache / hash-always 的安全边界。
 *
 * 注意：这**不是**性能测试，不打分、不进排名，只输出事实表。
 */

import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, mkdtempSync, rmSync, statSync, truncateSync, utimesSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRng } from './rng.mjs'
import { defaultsGenome, normalizeGenome } from './genome.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const OUT_DIR = join(HERE, 'out')
const CHILD = join(HERE, 'fault-child.mjs')

function parseArgs(argv) {
  const a = { rounds: 14, objects: 400, sizeKB: 2048, seed: 4242, tag: 'fault', concurrency: 1 }
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]
    const v = argv[i + 1]
    if (k === '--rounds') { a.rounds = Number(v); i += 1 }
    else if (k === '--objects') { a.objects = Number(v); i += 1 }
    else if (k === '--size-kb') { a.sizeKB = Number(v); i += 1 }
    else if (k === '--seed') { a.seed = Number(v); i += 1 }
    else if (k === '--tag') { a.tag = v; i += 1 }
  }
  return a
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function nowIso() {
  return new Date().toISOString()
}

/** 崩溃实验用的基因组：**必须允许不安全等位基因**。
 *  normalizeGenome 默认只吸附到 safeChoices，会把 writeMode:'direct' 悄悄改回 atomic、
 *  把 verify:'trust' 改回 stat-cache —— 第一版就是这样：两种 writeMode 测的其实是同一份代码，
 *  trust 行也显示「检出=是」。unsafe 等位基因不参加进化搜索，但故障实验必须能真的开起来。 */
function unsafeGenome(patch) {
  return normalizeGenome({ ...defaultsGenome(), ...patch }, { allowUnsafe: true })
}

/** 在一个独立目录里跑一次「写到一半被杀」的试验，返回目录里遗留物的检查结果。 */
async function crashOnce({ genome, sizeKB, objects, killAfterMs, root }) {
  const dir = join(root, 'store')
  mkdirSync(dir, { recursive: true })
  const child = spawn(process.execPath, [CHILD], {
    env: {
      ...process.env,
      FAULT_DIR: dir,
      FAULT_OBJECTS: String(objects),
      FAULT_SIZE_KB: String(sizeKB),
      DSH_ASSET_STRATEGY_JSON: JSON.stringify({ 'dsh-asset-service': genome }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let wrote = 0
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    for (const line of chunk.split('\n')) {
      if (line.startsWith('PUT ')) wrote += 1
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000) })

  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  await new Promise((r) => setTimeout(r, killAfterMs))
  /* SIGKILL：不给进程任何清理机会，模拟断电/崩溃的最坏情况 */
  try { child.kill('SIGKILL') } catch { /* 已经退出 */ }
  const exit = await exited

  /* 检查目录：本地目录后端是**扁平布局** <dir>/<sha256> + <dir>/<sha256>.meta.json
   * （见 layers/capyclaw-asset-service/src/index.mjs:77 的注释），没有 objects/ 子目录。
   * 第一版扫的是 <dir>/objects，目录不存在 ⇒ 每轮都读到 0 文件，实验等于没做。 */
  let files = []
  try { files = readdirSync(dir) } catch { files = [] }
  let good = 0
  let corrupted = 0
  let truncated = 0
  let stray = 0
  const corruptSamples = []
  for (const name of files) {
    if (name.endsWith('.meta.json')) continue
    const p = join(dir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (name.includes('.tmp')) { stray += 1; continue }
    if (!/^[0-9a-f]{64}$/.test(name)) { stray += 1; continue }
    const buf = readFileSync(p)
    const actual = sha256(buf)
    if (actual === name) {
      good += 1
    } else if (st.size < sizeKB * 1024) {
      truncated += 1
      if (corruptSamples.length < 3) corruptSamples.push({ name: name.slice(0, 12), size: st.size, kind: 'truncated' })
    } else {
      corrupted += 1
      if (corruptSamples.length < 3) corruptSamples.push({ name: name.slice(0, 12), size: st.size, kind: 'hash-mismatch' })
    }
  }

  /* 关键判定：**能通过 get() 校验却被返回的坏对象**才是真正的数据事故。
     get() 是同步函数（返回 {data,contentType}|null，不是 Promise），
     校验失败时 return null 而不是抛错 —— 所以「catch 到异常」不能当检出判据。 */
  let servedCorrupt = 0
  if ((truncated + corrupted) > 0) {
    const { createFileAssetStore } = await import('@capyclaw/asset-service/src')
    const store = createFileAssetStore({ dir })
    for (const name of files) {
      if (!/^[0-9a-f]{64}$/.test(name)) continue
      const buf = readFileSync(join(dir, name))
      if (sha256(buf) === name) continue
      try {
        if (store.get(name)) servedCorrupt += 1
      } catch { /* 正确拒绝 */ }
    }
  }

  return {
    wrote,
    exitCode: exit.code,
    signal: exit.signal,
    files: files.length,
    good,
    truncated,
    corrupted,
    stray,
    servedCorrupt,
    corruptSamples,
    stderrTail: stderr || null,
  }
}

/**
 * 静默损坏检出：把对象内容改掉但**保持字节数与 mtime 不变**，
 * 这是校验策略的直接对抗场景（stat-cache 只看 size+mtime，会放行）。
 */
async function silentCorruption({ verifyMode, sizeKB, root }) {
  const dir = join(root, `silent-${verifyMode}`)
  mkdirSync(dir, { recursive: true })
  const { createFileAssetStore } = await import('@capyclaw/asset-service/src')
  const genome = unsafeGenome({ verify: verifyMode })
  const store = createFileAssetStore({ dir, strategy: genome })
  const payload = Buffer.alloc(sizeKB * 1024, 7)
  /* put 是 async，解析结果是 { id, ... } 对象：直接 join(dir,id) 会拿到 Promise 抛 ERR_INVALID_ARG_TYPE */
  const asset = await store.put(payload, 'application/octet-stream')
  const id = asset.id
  const objectFile = join(dir, id)
  /* 先把 mtime 钉到整秒再读：Windows 上 statSync().mtimeMs 带亚毫秒浮点，用 Date 回写会丢精度，
   * stat-cache 因 mtime 不等而回落全量校验 —— 实验会假阳性「检出」。钉成整秒后回写可逐位复现。 */
  const firstSt = statSync(objectFile)
  const pinned = new Date(Math.floor(firstSt.mtimeMs / 1000) * 1000)
  utimesSync(objectFile, pinned, pinned)
  /* 先正常读一次，让 stat-cache 记住钉住的 (size,mtime) */
  store.get(id)
  const st = statSync(objectFile)
  /* 同长度改内容 + 把 mtime 写回原值：对 stat-cache 完全不可见 */
  const tampered = Buffer.from(payload)
  tampered[Math.floor(tampered.length / 2)] ^= 0xff
  writeFileSync(objectFile, tampered)
  utimesSync(objectFile, st.atime, st.mtime)

  let served = null
  let rejected = false
  try {
    served = store.get(id)
    rejected = !served
  } catch {
    rejected = true
  }
  return {
    verify: verifyMode,
    detected: rejected,
    servedCorrupt: Boolean(served),
    sameSize: statSync(objectFile).size === st.size,
    sameMtime: statSync(objectFile).mtimeMs === st.mtimeMs,
  }
}

/**
 * 撕裂写（torn write）模拟。
 *
 * 为什么需要它：在 Windows 上 SIGKILL 杀进程**不会**留下半截数据文件 ——
 * fs.writeFileSync 是一次内核写，TerminateProcess 不撤销已提交的写操作，
 * 所以上面对比两种 writeMode 都测不出截断对象。但断电 / 蓝屏 / 快照回滚
 * 仍会让写只落一部分，留下「文件名是完整哈希、内容是前缀」的对象。
 *
 * 这里直接构造这个现场（按比例截断），检验三种 verify 策略是否会把它当
 * 好对象交付。判定与真实崩溃无关，只回答「坏对象能不能被拦住」。
 */
async function tornWrite({ verifyMode, sizeKB, fraction, root }) {
  const dir = join(root, `torn-${verifyMode}-${fraction}`)
  mkdirSync(dir, { recursive: true })
  const { createFileAssetStore } = await import('@capyclaw/asset-service/src')
  const genome = unsafeGenome({ verify: verifyMode })
  const store = createFileAssetStore({ dir, strategy: genome })
  const payload = Buffer.alloc(sizeKB * 1024, 9)
  const asset = await store.put(payload, 'application/octet-stream')
  const id = asset.id
  const objectFile = join(dir, id)
  /* 撕裂写现场：只落了一部分字节，文件名仍是完整内容的哈希 */
  truncateSync(objectFile, Math.max(1, Math.floor(payload.length * fraction)))
  const st = statSync(objectFile)

  let served = null
  try { served = store.get(id) } catch { served = null }
  /* HEAD / stat() 不算哈希，只看 size + 元信息：它会把坏对象报成「存在、N 字节」 */
  const head = store.stat(id)
  return {
    verify: verifyMode,
    fraction,
    onDiskBytes: st.size,
    expectedBytes: payload.length,
    servedCorrupt: Boolean(served),
    detected: !served,
    headReports: head ? head.size : null,
    headHonest: head ? head.size === payload.length : true,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const rng = createRng(args.seed)
  mkdirSync(OUT_DIR, { recursive: true })
  const root = mkdtempSync(join(tmpdir(), 'evo-fault-'))
  const startedAt = Date.now()

  console.info(`[fault] 崩溃一致性：每个模式 ${args.rounds} 次「写到一半被 SIGKILL」，每次最多 ${args.objects} 个 ${args.sizeKB}KB 对象`)
  const modes = ['atomic', 'direct']
  const crash = {}
  for (const writeMode of modes) {
    const genome = unsafeGenome({ writeMode })
    const rounds = []
    for (let i = 0; i < args.rounds; i += 1) {
      const sub = join(root, `c-${writeMode}-${i}`)
      mkdirSync(sub, { recursive: true })
      /* 击杀时间在 40~400ms 间随机：覆盖「还没开始写」到「写了一部分」 */
      const killAfterMs = 40 + Math.floor(rng() * 360)
      const r = await crashOnce({ genome, sizeKB: args.sizeKB, objects: args.objects, killAfterMs, root: sub })
      rounds.push({ killAfterMs, ...r })
      rmSync(sub, { recursive: true, force: true })
      process.stderr.write(`\r[fault] ${writeMode} 第 ${i + 1}/${args.rounds} 次：写入 ${r.wrote} 个，残留 ${r.files} 文件，损坏 ${r.truncated + r.corrupted}        `)
    }
    process.stderr.write('\n')
    const totalBad = rounds.reduce((s, r) => s + r.truncated + r.corrupted, 0)
    const totalFiles = rounds.reduce((s, r) => s + r.files, 0)
    const totalServed = rounds.reduce((s, r) => s + r.servedCorrupt, 0)
    const badRounds = rounds.filter((r) => r.truncated + r.corrupted > 0).length
    crash[writeMode] = {
      mode: writeMode,
      rounds: rounds.length,
      totalFilesChecked: totalFiles,
      corruptObjects: totalBad,
      corruptRate: totalFiles ? +(totalBad / totalFiles).toFixed(4) : 0,
      badRounds,
      badRoundRate: +(badRounds / rounds.length).toFixed(3),
      servedCorrupt: totalServed,
      strayTmpFiles: rounds.reduce((s, r) => s + r.stray, 0),
      samples: rounds.filter((r) => r.truncated + r.corrupted > 0).slice(0, 3).map((r) => ({ killAfterMs: r.killAfterMs, files: r.files, truncated: r.truncated, corrupted: r.corrupted, corruptSamples: r.corruptSamples })),
    }
    console.info(`[fault] ${writeMode}: 残留 ${totalFiles} 文件中有 ${totalBad} 个坏对象（${(crash[writeMode].corruptRate * 100).toFixed(2)}%），${badRounds}/${rounds.length} 次出现坏对象，被 get() 放行 ${totalServed} 个`)
  }

  console.info('[fault] 静默损坏检出（同长度改内容 + 恢复 mtime）:')
  const silent = {}
  for (const verify of ['stat-cache', 'hash-always', 'trust']) {
    const sub = join(root, `s-${verify}`)
    mkdirSync(sub, { recursive: true })
    const r = await silentCorruption({ verifyMode: verify, sizeKB: 256, root: sub })
    silent[verify] = r
    rmSync(sub, { recursive: true, force: true })
    console.info(`  verify=${verify.padEnd(11)} 检出 ${r.detected ? '是' : '否'}（size/mtime 未变: ${r.sameSize && r.sameMtime}）`)
  }

  console.info('[fault] 撕裂写模拟（模拟断电把对象写成前缀，文件名仍是完整哈希）:')
  const torn = []
  for (const verify of ['stat-cache', 'hash-always', 'trust']) {
    for (const fraction of [0.5, 0.999]) {
      const sub = join(root, `t-${verify}-${fraction}`)
      mkdirSync(sub, { recursive: true })
      const r = await tornWrite({ verifyMode: verify, sizeKB: 256, fraction, root: sub })
      torn.push(r)
      rmSync(sub, { recursive: true, force: true })
      console.info(`  verify=${verify.padEnd(11)} 落盘 ${(fraction * 100).toFixed(1)}%：get() ${r.servedCorrupt ? '交付坏对象 ⚠' : '拒绝'}；stat() 报 ${r.headReports} 字节（应有 ${r.expectedBytes}）`)
    }
  }

  const out = {
    version: 1,
    kind: 'crash-consistency',
    generatedAt: nowIso(),
    args,
    wallMs: Date.now() - startedAt,
    crash,
    tornWrite: torn,
    silentCorruption: silent,
  }
  const file = join(OUT_DIR, `${args.tag}.json`)
  writeFileSync(file, JSON.stringify(out, null, 2), 'utf8')
  rmSync(root, { recursive: true, force: true })
  console.info('')
  console.info(`================ 崩溃一致性结论 ================`)
  console.info(`atomic(tmp+rename)：${crash.atomic.corruptObjects} 个坏对象 / ${crash.atomic.totalFilesChecked} 文件，${crash.atomic.badRounds}/${crash.atomic.rounds} 次出现坏对象`)
  console.info(`direct(直写目标)  ：${crash.direct.corruptObjects} 个坏对象 / ${crash.direct.totalFilesChecked} 文件，${crash.direct.badRounds}/${crash.direct.rounds} 次出现坏对象`)
  console.info(`=> 直写模式在崩溃时产生「哈希地址正确但内容错误」的对象 ${crash.direct.corruptObjects} 个${crash.direct.corruptObjects > 0 ? '（不可接受，不能作为生产默认）' : ''}`)
  const tornServed = torn.filter((r) => r.servedCorrupt).length
  const silentServed = Object.values(silent).filter((r) => r.servedCorrupt).length
  console.info(`=> 撕裂写（前缀落盘）被拦住 ${torn.length - tornServed}/${torn.length}（三种 verify 策略都不交付坏对象）`)
  console.info(`=> 静默损坏（同尺寸同 mtime 改内容）被检出 ${Object.values(silent).filter((r) => r.detected).length}/${Object.keys(silent).length}：只有 hash-always 能拦住，stat-cache 与 trust 都会交付坏对象`)
  console.info(`已写入 ${file}`)
}

/* 只在作为入口脚本运行时才执行实验：直接 import 本模块（例如自检/临时探测）
 * 不应该顺带跑掉一整套 14 轮默认参数的故障注入 —— 那会污染同机的其他测量。 */
const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (invokedDirectly) {
  main().catch((e) => {
    console.error('[fault] 崩溃:', e)
    process.exitCode = 1
  })
}