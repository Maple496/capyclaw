/* 一次性探针：隔离 cold put 路径上「登记校验缓存的 2 次 stat」的边际成本。
 * 形状与 createFileAssetStore.put 冷路径一致：write tmp + rename（data+meta），
 * 对照组不做 stat，实验组追加 statSync(data)+statSync(meta)。各 60 次取中位数。 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-stat-'))
const buf = Buffer.alloc(1024 * 1024, 7)
const med = (a) => a.sort((x, y) => x - y)[a.length >> 1]

function trial(seedStats) {
  const ts = []
  for (let i = 0; i < 60; i++) {
    const f = path.join(dir, `f${seedStats ? 's' : 'n'}${i}`)
    const t0 = performance.now()
    fs.writeFileSync(f + '.tmp', buf)
    fs.renameSync(f + '.tmp', f)
    fs.writeFileSync(f + '.meta.tmp', '{}')
    fs.renameSync(f + '.meta.tmp', f + '.meta')
    if (seedStats) { fs.statSync(f); fs.statSync(f + '.meta') }
    ts.push(performance.now() - t0)
  }
  return med(ts)
}
trial(false); trial(true) /* warmup */
const noSeed = trial(false)
const seed = trial(true)
console.log(`cold-put shape, no seeding stats : ${noSeed.toFixed(4)} ms`)
console.log(`cold-put shape, +2 seeding stats : ${seed.toFixed(4)} ms`)
console.log(`marginal cost of 2 stats         : ${(seed - noSeed).toFixed(4)} ms`)
fs.rmSync(dir, { recursive: true, force: true })