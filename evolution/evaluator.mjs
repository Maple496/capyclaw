/**
 * 父进程侧的评估器：把「对某个基因组跑一次电池」封装成一个可并发、可超时、可重试的操作。
 *
 * 隔离三件事：
 *   - 进程隔离：每次评估一个全新 node 进程（策略是进程级单例，见 evaluator-child.mjs）；
 *   - 目录隔离：子进程自己在系统临时目录建临时根，结束即删；
 *   - 端口隔离：电池内部 listen({ port: 0 })。
 *
 * 并发度默认留 1 个核给调度与 I/O：评估是 CPU+磁盘混合负载，跑满核数会让所有样本
 * 一起变慢，反而降低不同方案之间的可比性。并发度由 CLI/环境决定，写进报告。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { genomeEnv } from './genome.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHILD = path.join(HERE, 'evaluator-child.mjs')

/**
 * 跑一次评估。
 * @param {object} genome 扁平基因组
 * @param {object} [opts]
 * @param {number} [opts.nScale] 样本量缩放
 * @param {number} [opts.timeoutMs] 超时（默认 180s）
 * @param {string} [opts.label] 日志标签
 * @returns {Promise<{ok:true, result:object, wallMs:number} | {ok:false, error:object, wallMs:number}>}
 */
export function evaluateGenome(genome, { nScale = 1, timeoutMs = 180000, seed = 1 } = {}) {
  const startedAt = Date.now()
  const dir = mkdtempSync(path.join(os.tmpdir(), 'evo-eval-'))
  const outFile = path.join(dir, 'out.log')
  const env = {
    ...process.env,
    ...genomeEnv(genome),
    EVO_GENOME: JSON.stringify(genome),
    EVO_NSCALE: String(nScale),
    EVO_SEED: String(seed),
    EVO_OUT_FILE: outFile,
  }
  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let timer = null
    let child = null
    const finish = (outcome) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
      resolve(outcome)
    }
    const readOut = () => {
      try { return readFileSync(outFile, 'utf8') } catch { return '' }
    }
    timer = setTimeout(() => {
      timedOut = true
      try { if (child) child.kill('SIGKILL') } catch { /* 已退出 */ }
    }, timeoutMs)
    try {
      child = spawn(process.execPath, [CHILD], {
        env,
        cwd: HERE,
        stdio: 'ignore', /* 无管道：结果走 EVO_OUT_FILE，受限沙箱也能跑 */
        windowsHide: true,
      })
    } catch (error) {
      finish({ ok: false, wallMs: Date.now() - startedAt, error: { phase: 'exec', message: String(error.message).slice(0, 500) }, stderrTail: '' })
      return
    }
    child.on('error', (error) => {
      finish({ ok: false, wallMs: Date.now() - startedAt, error: { phase: 'exec', message: String(error.message).slice(0, 500) }, stderrTail: '' })
    })
    child.on('close', (code, signal) => {
      const wallMs = Date.now() - startedAt
      const text = readOut()
      const resultLine = text.split(/\r?\n/).find((line) => line.startsWith('EVO_RESULT '))
      if (resultLine) {
        try {
          const result = JSON.parse(resultLine.slice('EVO_RESULT '.length))
          finish({ ok: true, result, wallMs, stderrTail: '' })
          return
        } catch (parseError) {
          finish({ ok: false, wallMs, error: { phase: 'parse', message: String(parseError.message) }, stderrTail: '' })
          return
        }
      }
      const errorLine = text.split(/\r?\n/).find((line) => line.startsWith('EVO_ERROR '))
      if (errorLine) {
        try {
          finish({ ok: false, wallMs, error: JSON.parse(errorLine.slice('EVO_ERROR '.length)), stderrTail: '' })
          return
        } catch { /* 落到下面统一失败分支 */ }
      }
      const reason = timedOut ? 'timeout' : 'exec'
      const detail = tail(text, 4, 600) || `child exited ${code === null ? signal : code}`
      finish({
        ok: false,
        wallMs,
        error: { phase: reason, message: detail.slice(0, 500) },
        stderrTail: '',
      })
    })
  })
}

function tail(text, maxLines = 6, maxChars = 1200) {
  const lines = String(text || '').split(/\r?\n/).filter(Boolean)
  const sliced = lines.slice(-maxLines).join('\n')
  return sliced.length > maxChars ? sliced.slice(-maxChars) : sliced
}

/** 并发池：最多 concurrency 个评估同时进行，保持输入顺序返回。 */
export async function evaluatePool(genomes, { concurrency = 2, nScale = 1, seed = 1, onSettled = null } = {}) {
  const results = new Array(genomes.length)
  let next = 0
  let done = 0
  async function worker() {
    while (true) {
      const i = next++
      if (i >= genomes.length) return
      const outcome = await evaluateGenome(genomes[i], { nScale, seed })
      results[i] = outcome
      done += 1
      if (onSettled) {
        try { onSettled({ index: i, genome: genomes[i], outcome, done, total: genomes.length }) } catch { /* 回调失败不影响评估 */ }
      }
    }
  }
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, genomes.length)) }, () => worker())
  await Promise.all(workers)
  return results
}

export { CHILD as CHILD_PATH }