/**
 * D 集打包：把 mirror/official/<pkg> 逐个打成 mirror/dist/<pkg>-<version>.zip，再生成 mirror/index.json。
 *
 * ZIP 本体复用 tooling/tools/capyclaw-plugin-release 的 packPlugin（发布闸、manifest 自检、
 * 依赖实体化都在那里），只是把输出根指到 mirror/，所以 D 是一个自洽的发布单元：
 *   mirror/official/*  源码成品（源码工程的产物 + 直接维护的老包）
 *   mirror/dist/*.zip  分发包
 *   mirror/index.json  索引（file 字段写 `mirror/dist/...`，相对仓库根）
 *
 * 用法：node mirror/scripts/release.mjs [--only <pkg>]
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const D = path.resolve(HERE, '..')
const ROOT = path.resolve(D, '..')
const OFFICIAL = path.join(D, 'official')
const DIST = path.join(D, 'dist')
const TMP = path.join(D, '.release-tmp')

const only = (() => {
  const i = process.argv.indexOf('--only')
  return i > 0 ? process.argv[i + 1] : null
})()

const mod = await import(pathToFileURL(path.join(ROOT, 'tooling', 'tools', 'capyclaw-plugin-release', 'lib', 'index.mjs')).href)
const { releasePlugin, readZipEntry, compareVersions } = mod

fs.rmSync(TMP, { recursive: true, force: true })
fs.mkdirSync(DIST, { recursive: true })

const names = fs.readdirSync(OFFICIAL)
  .filter((name) => fs.statSync(path.join(OFFICIAL, name)).isDirectory())
  .filter((name) => !only || name === only || name === `capyclaw-${only}`)
  .sort()

if (!names.length) {
  console.error(`没有匹配的包（--only ${only}）`)
  process.exit(1)
}

let failed = 0
for (const name of names) {
  const dir = path.join(OFFICIAL, name)
  try {
    // out 指到临时根，className 用 B 只是为了拿到 <out>/artifacts/publish，随后我们把文件搬进 mirror/dist。
    // root 指仓库根：依赖实体化从仓库 node_modules 里找 @capyclaw/*，与 B 的打包口径一致。
    const result = await releasePlugin(dir, { out: TMP, root: ROOT, className: 'B' })
    const target = path.join(DIST, path.basename(result.outFile))
    fs.copyFileSync(result.outFile, target)
    const { pkg } = result
    const size = fs.statSync(target).size
    const deps = result.vendored?.length ? `，实体化依赖 ${result.vendored.length} 个` : ''
    const missing = result.missingDependencies?.length ? `，缺依赖 ${result.missingDependencies.join(',')}` : ''
    console.log(`  ${pkg.name}@${pkg.version}  ${(size / 1024).toFixed(1)} KiB  ${path.basename(target)}${deps}${missing}`)
  } catch (error) {
    failed += 1
    console.error(`✗ ${name}: ${String(error.message).split('\n')[0]}`)
  }
}
fs.rmSync(TMP, { recursive: true, force: true })

// ── 索引 ────────────────────────────────────────────────────────────────
// 元数据一律从 zip 内的 package.json 读（和 B 的 buildIndex 同一口径，不看文件名约定）。
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const entries = []
for (const file of fs.readdirSync(DIST).filter((f) => f.toLowerCase().endsWith('.zip')).sort()) {
  const zipFile = path.join(DIST, file)
  const raw = readZipEntry(zipFile, 'package.json')
  if (!raw) { console.warn(`  · 跳过 ${file}：包里没有 package.json`); continue }
  const pkg = JSON.parse(raw.toString('utf8'))
  entries.push({
    name: pkg.name,
    version: pkg.version,
    title: pkg.meta?.title || pkg.name,
    description: pkg.meta?.description || pkg.description || '',
    category: pkg.dsh?.category || '',
    platform: pkg.dsh?.platform || '',
    bundle: Boolean(pkg.dsh?.bundle),
    client: Boolean(pkg.dsh?.client),
    dsh: pkg.engines?.dsh || '',
    class: 'D',
    file: `mirror/dist/${file}`,
    sha256: sha256(zipFile),
    size: fs.statSync(zipFile).size,
    latest: false,
  })
}
/* latest 必须按版本算：mirror/dist 会同时放同一个包的多代 zip（core 有 12 代、broker 有 12 代），
 * 之前无条件写 true，一个索引里出现 12 个 latest，消费方取哪个全看数组顺序。 */
const highest = new Map()
for (const entry of entries) {
  const current = highest.get(entry.name)
  if (!current || compareVersions(entry.version, current) > 0) highest.set(entry.name, entry.version)
}
for (const entry of entries) entry.latest = highest.get(entry.name) === entry.version
entries.sort((a, b) => (a.name === b.name ? compareVersions(b.version, a.version) : a.name.localeCompare(b.name)))

const index = {
  schema: 1,
  channel: 'stable',
  generatedAt: new Date().toISOString(),
  plugins: entries,
}
fs.writeFileSync(path.join(D, 'index.json'), JSON.stringify(index, null, 2) + '\n')
console.log(`\n✓ mirror/index.json：${entries.length} 条`)
if (failed) {
  console.error(`✗ ${failed} 个包打包失败`)
  process.exit(1)
}
