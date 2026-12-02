/**
 * 评估子进程入口：一个进程只评估**一个**基因组。
 *
 * 为什么要独立进程：策略/调优在两个包里都是进程级单例（`setStrategy`/`tuning` 缓存），
 * 同一进程连续评估多套方案会带上前一家的内存与页缓存状态，测量不可比。独立进程 + 独立
 * 临时目录 + 随机端口，是能拿到的最大隔离度。
 *
 * 协议（父进程 evaluator.mjs 依赖它，勿随意改）：
 *   输入：env DSH_ASSET_STRATEGY_JSON / DSH_TUNING_JSON（由 genomeEnv 生成）+ EVO_GENOME
 *   输出：stdout 一行 `EVO_RESULT {json}`；失败时 `EVO_ERROR {json}` 并以非零码退出。
 *   只看带前缀的行：即使子进程意外打了别的日志，父进程也不会解析错。
 */
import { runBattery } from './battery.mjs'

const MARK = 'EVO_RESULT '

function readGenome() {
  const raw = process.env.EVO_GENOME
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

async function main() {
  const expectedGenome = readGenome()
  const nScale = Number(process.env.EVO_NSCALE || 1) || 1
  const seed = Number(process.env.EVO_SEED || 1) || 1
  const result = await runBattery({ expectedGenome, nScale, seed })
  /* 注入没落地就明确失败：宁可丢掉这个基因组，也不要拿错的数据参与排名。 */
  if (Array.isArray(result.injectionMismatch) && result.injectionMismatch.length > 0) {
    process.stdout.write('EVO_ERROR ' + JSON.stringify({
      phase: 'injection',
      mismatches: result.injectionMismatch,
      requested: expectedGenome,
      effective: result.effectiveGenome,
    }) + '\n')
    process.exitCode = 2
    return
  }
  process.stdout.write(MARK + JSON.stringify(result) + '\n')
}

main().catch((error) => {
  process.stdout.write('EVO_ERROR ' + JSON.stringify({
    phase: 'battery',
    message: String(error && error.message ? error.message : error),
    stack: String(error && error.stack ? error.stack : '').split('\n').slice(0, 6).join('\n'),
  }) + '\n')
  process.exitCode = 1
})