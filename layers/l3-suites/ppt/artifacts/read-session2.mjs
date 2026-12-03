/* 解 append-only 多帧 zstd：逐帧解，拼成一个 jsonl。
 * 用法：node artifacts/read-session2.mjs <sessionDirName> [outName] */
import { mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const SESSIONS = join(DSH_HOME, 'sessions')
const want = process.argv[2]
const out = process.argv[3] || join(process.cwd(), 'artifacts', 'tmp-inspect', 'session.jsonl')

let file = null
for (const dir of readdirSync(SESSIONS)) {
  const p = join(SESSIONS, dir, `session-${want}`, 'session.v4.jsonl.zstd')
  try { statSync(p); file = p; break } catch { /* 继续找 */ }
}
if (!file) { console.error('没找到会话：' + want); process.exit(1) }

const buf = readFileSync(file)
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const offsets = []
for (let i = 0; i + 4 <= buf.length; i++) if (buf.compare(MAGIC, 0, 4, i, i + 4) === 0) offsets.push(i)

const parts = []
let ok = 0
let bad = 0
for (let k = 0; k < offsets.length; k++) {
  const off = offsets[k]
  const slice = buf.subarray(off, k + 1 < offsets.length ? offsets[k + 1] : buf.length)
  try { parts.push(zstdDecompressSync(slice)); ok++ } catch { bad++ }
}
const text = Buffer.concat(parts).toString('utf8')
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, text)
console.log(`file=${file}`)
console.log(`frames=${offsets.length} ok=${ok} bad=${bad} bytes=${buf.length} -> ${text.length} chars, ${text.split('\n').length} lines`)
