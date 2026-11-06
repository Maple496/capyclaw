/**
 * suite 拼装产物的「源指纹」。
 *
 * C 段（build/assemble-suite.mjs）在拼装时把源的指纹写进 assemble.json；
 * 之后任何一步（release-all / check）都能重算并比对，判断
 * `dist/suites/<bridge>/package` 是否已经落后于 B 段产物。
 *
 * 为什么需要它：拼装是「拷贝 + 改写路径」的快照操作。如果只跑了 npm run build
 * 而没重跑 assemble，release-all 会把**旧成员**打进的 zip——包能装、能起，
 * 但内容是上一代，属于最难发现的漂移。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** 运行时状态与依赖目录不属于源内容。 */
const SKIP_DIRS = new Set(['node_modules', 'data', '.host', '.git', 'coverage', 'dist', '__pycache__', '.cache'])

function walk(dir, base, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    const rel = full.slice(base.length + 1).split('\\').join('/')
    if (entry.isDirectory()) walk(full, base, out)
    else if (entry.isFile()) out.push([rel, full])
  }
}

/** 目录集合 → sha256（路径 + 内容，含成员命名空间，排序后稳定）。 */
export function hashDirs({ baseDir, dirs }) {
  const entries = []
  for (const [namespace, dir] of Object.entries(dirs)) {
    if (!existsSync(dir)) continue
    const files = []
    walk(dir, dir, files)
    for (const [rel, full] of files) entries.push([`${namespace}/${rel}`, full])
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const hash = createHash('sha256')
  for (const [rel, full] of entries) {
    hash.update(rel)
    hash.update('\0')
    hash.update(readFileSync(full))
    hash.update('\0')
  }
  return { hash: hash.digest('hex'), files: entries.length }
}

/**
 * 给定一个 **B 段 suite 目录**（projects/<id>/artifacts/plugin/<suite>），
 * 算出「suite 外壳 + 全部成员包」的内容指纹。
 *
 * manifest 里的 packages[].path 相对 suite 目录解析：B 段是 ../capyclaw-xxx，
 * 拼装产物是 ./node_modules/@scope/xxx——两种形态都能算，但只有源目录的指纹
 * 会与 assemble.json 里记录的值一致。
 */
export function fingerprintSuite(suiteDir) {
  const manifestFile = join(suiteDir, 'dsh-suite.json')
  if (!existsSync(manifestFile)) {
    throw new Error(`suite 缺少 dsh-suite.json（先跑 npm run build）: ${suiteDir}`)
  }
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  const members = {}
  for (const [name, entry] of Object.entries(manifest.packages || {})) {
    if (!entry || typeof entry.path !== 'string') continue
    const dir = resolve(suiteDir, entry.path)
    if (existsSync(join(dir, 'package.json'))) members[name] = dir
  }
  const result = hashDirs({ dirs: { suite: suiteDir, ...members } })
  return { ...result, members: Object.keys(members).sort() }
}
