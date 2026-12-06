import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

/**
 * 逐段跑 package.json 的 test:all，每段日志落到 dist/test-all/<ts>/NN-<id>.log。
 *
 * 为什么不用 `npm run test:all`：它是一条 `&&` 长链，CI 上任何一段红都只留一个
 * `Process completed with exit code 1.`——哪一段、为什么，全被长链吞掉（CI step 10
 * 第一次跑就是这样无从定位）。这里保留同样的顺序与失败即停语义，但把每一段的
 * 输出落盘并在失败时打印尾部，失败原因不再靠猜。
 */
const root = process.cwd()
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const chain = pkg.scripts['test:all']
const steps = chain.split(/\s+&&\s+/).map((s) => s.trim()).filter(Boolean)
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const dir = path.join(root, 'dist', 'test-all', stamp)
fs.mkdirSync(dir, { recursive: true })
const TAIL = 40
let failed = null
const rows = []
for (let i = 0; i < steps.length; i++) {
  const cmd = steps[i]
  const id = cmd.replace(/\s+/g, '-').replace(/[^\w.-]/g, '_').slice(0, 80)
  const base = path.join(dir, `${String(i).padStart(2, '0')}-${id}`)
  const started = Date.now()
  const result = spawnSync(cmd, {
    cwd: root,
    shell: true,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const elapsed = Date.now() - started
  fs.writeFileSync(`${base}.log`, `${cmd}\n\n===== stdout =====\n${result.stdout ?? ''}\n===== stderr =====\n${result.stderr ?? ''}\n`)
  const ok = result.status === 0
  rows.push({ id, cmd, ok, elapsed, log: `${base}.log` })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${cmd} (${elapsed}ms)`)
  if (!ok) {
    failed = rows.at(-1)
    break
  }
}
const summary = { stamp, total: steps.length, ran: rows.length, ok: failed === null, failed, rows }
fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2))
if (failed) {
  const tail = fs.readFileSync(failed.log, 'utf8').split(/\r?\n/)
  console.error(`\ntest:all 失败于第 ${rows.length} 段：${failed.cmd}`)
  console.error(`日志：${failed.log}\n`)
  console.error(tail.slice(-TAIL).join('\n'))
  console.error(`\n::error title=${failed.id}::${failed.cmd} 失败`)
  process.exit(1)
}
console.log(`\ntest:all: ${steps.length}/${steps.length} 通过`)
