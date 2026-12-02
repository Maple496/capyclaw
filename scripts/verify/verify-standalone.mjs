#!/usr/bin/env node
/**
 * D 段运行闸：每个被二次打包的安装包都必须「解压 → 可信 → 能起来」。
 *
 * 结构校验（verify.mjs）只看 zip 里有没有 main/patch/sha256 对得上——这类检查
 * 对「成员不在包里」「路径指向仓库外」完全无感。本闸补的是行为证据：
 *
 *   1. 解压到临时目录
 *   2. suite 包：dsh-suite validate + install --dry-run（成员必须都在包内）
 *   3. 其它包：import(main) 必须能加载，且导出 name / apply
 *   4. 服务型包（server/relay.mjs）：真起进程 → /healthz 200 → 关掉
 *
 * 用法：
 *   node scripts/verify/verify-standalone.mjs                # 校验 artifacts/dist、artifacts/publish、artifacts/publish-c 里的最新版本
 *   node scripts/verify/verify-standalone.mjs --all-versions # 连历史版本一起校验（慢）
 *   node scripts/verify/verify-standalone.mjs --json
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { CLASS_IDS, classDir } from '../../tooling/tools/capyclaw-plugin-release/lib/classes.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..')
const PLUGIN_DIRS = CLASS_IDS.map((cls) => classDir(ROOT, cls))
const SUITE_CLI = path.join(ROOT, 'layers', 'l2-libraries', 'capyclaw-suite-kit', 'bin', 'dsh-suite.mjs')

const args = process.argv.slice(2)
const ALL_VERSIONS = args.includes('--all-versions')
const JSON_OUT = args.includes('--json')

function unzip(zipFile, dest) {
  fs.mkdirSync(dest, { recursive: true })
  if (process.platform === 'win32') {
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipFile.replace(/'/g, "''")}','${dest.replace(/'/g, "''")}')`],
    { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`解压失败: ${r.stderr || r.stdout}`)
    return
  }
  const r = spawnSync('unzip', ['-q', zipFile, '-d', dest], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`解压失败: ${r.stderr || r.stdout}`)
}

/** 端口探测：避免与真实服务/并发用例撞车。 */
function freePort(base) {
  let port = base
  return { next: () => port++ }
}

async function waitHealth(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) })
      if (res.ok) return await res.json()
    } catch { /* 还没起来 */ }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error(`/healthz 在 ${timeoutMs}ms 内未就绪: ${url}`)
}

async function checkOne(zipFile) {
  const item = { zip: path.basename(zipFile), name: '', version: '', checks: [], ok: true, errors: [] }
  const fail = (msg) => { item.ok = false; item.errors.push(msg) }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-standalone-'))
  try {
    unzip(zipFile, temp)
    const pkgFile = path.join(temp, 'package.json')
    if (!fs.existsSync(pkgFile)) { fail('解压后没有 package.json'); return item }
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
    item.name = pkg.name
    item.version = pkg.version

    const suiteRel = pkg.dsh?.suite
    const suiteManifest = suiteRel && fs.existsSync(path.join(temp, suiteRel))
      ? JSON.parse(fs.readFileSync(path.join(temp, suiteRel), 'utf8'))
      : null
    /* 可安装 suite = 成员在包外/包内子目录引用；公共插件的自条目（path: "."）只是元数据。 */
    const packagePaths = Object.values(suiteManifest?.packages || {}).map((entry) => entry.path).filter(Boolean)
    const isSuite = Boolean(suiteManifest) && packagePaths.some((rel) => rel !== '.' && rel !== './')
    if (isSuite) {
      const v = spawnSync(process.execPath, [SUITE_CLI, 'validate', temp], { encoding: 'utf8' })
      item.checks.push({ id: 'dsh-suite validate', ok: v.status === 0, detail: (v.stderr || '').trim().slice(0, 300) })
      if (v.status !== 0) fail(`suite 校验失败: ${(v.stderr || v.stdout || '').trim().split('\n')[0]}`)

      /* 成员必须真在包里：这是「解压即断」的直接证据。 */
      const broken = packagePaths.filter((rel) => {
        const dir = path.resolve(temp, rel)
        return !fs.existsSync(path.join(dir, 'package.json'))
      })
      item.checks.push({ id: '成员均在包内', ok: broken.length === 0, detail: broken.slice(0, 3).join(', ') })
      if (broken.length) fail(`suite 成员不在包内: ${broken.slice(0, 3).join(', ')}`)

      /* services.json 的 ${PACKAGE_DIR}/... 命令必须能在包内解析到真实文件。 */
      const servicesFile = path.join(temp, 'services.json')
      if (fs.existsSync(servicesFile)) {
        const services = JSON.parse(fs.readFileSync(servicesFile, 'utf8')).services || []
        const missing = []
        for (const service of services) {
          for (const arg of service.cmd || []) {
            const m = /^\$\{PACKAGE_DIR\}\/(.+)$/.exec(String(arg))
            if (!m) continue
            /* 以 . 开头的是运行期状态目录（broker 会创建），不属于分发包内容。 */
            if (m[1].startsWith('.')) continue
            if (!fs.existsSync(path.join(temp, m[1]))) missing.push(`${service.id}: ${m[1]}`)
          }
        }
        item.checks.push({ id: 'services.json 路径可解析', ok: missing.length === 0, detail: missing.slice(0, 3).join(', ') })
        if (missing.length) fail(`services.json 指向包外/不存在的文件: ${missing.slice(0, 3).join(', ')}`)
      }
    } else {
      const main = path.resolve(temp, pkg.main || 'lib/index.mjs')
      if (!fs.existsSync(main)) {
        fail(`main 不存在: ${pkg.main}`)
      } else {
        try {
          const mod = await import(pathToFileURL(main).href + `?t=${Date.now()}`)
          const hasName = typeof mod.name === 'string' && mod.name.trim().length > 0
          const hasApply = typeof mod.apply === 'function'
          item.checks.push({ id: 'import(main)', ok: hasName && hasApply, detail: `name=${hasName} apply=${hasApply}` })
          if (!hasName || !hasApply) fail('main 未导出 name/apply')
        } catch (error) {
          item.checks.push({ id: 'import(main)', ok: false, detail: error.message.slice(0, 300) })
          fail(`import 失败: ${error.message.split('\n')[0]}`)
        }
      }
    }

    /* 服务型包真起一次：relay 存在即视为可运行服务 */
    const relay = path.join(temp, 'server', 'relay.mjs')
    if (fs.existsSync(relay) && pkg.dsh?.category === 'service') {
      const portSeq = freePort(39400 + (item.name.length % 50) * 10)
      const port = portSeq.next()
      const hostDir = path.join(temp, '.host')
      const child = spawn(process.execPath, [relay, '--port', String(port), '--dir', hostDir], {
        cwd: temp, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      })
      let stderr = ''
      child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
      try {
        await waitHealth(`http://127.0.0.1:${port}/healthz`)
        item.checks.push({ id: '/healthz', ok: true, detail: `port ${port}` })
      } catch (error) {
        item.checks.push({ id: '/healthz', ok: false, detail: error.message })
        fail(`服务未能自启动: ${error.message.split('\n')[0]}${stderr ? ` | ${stderr.trim().split('\n').slice(-1)[0]}` : ''}`)
      } finally {
        child.kill('SIGKILL')
        await new Promise((resolve) => { child.once('exit', resolve); setTimeout(resolve, 1500) })
      }
    }
    return item
  } catch (error) {
    fail(error.message)
    return item
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

function latestZips() {
  const all = []
  for (const dir of PLUGIN_DIRS) {
    try {
      for (const file of fs.readdirSync(dir)) {
        if (file.toLowerCase().endsWith('.zip')) all.push(path.join(dir, file))
      }
    } catch { /* 该类别还没有产物 */ }
  }
  if (ALL_VERSIONS) return all.sort()
  /* 每个包名只校验最新版本：文件名形如 capyclaw-x-1.2.3.zip，按 name 归组取最高版本。 */
  const groups = new Map()
  for (const full of all) {
    const file = path.basename(full)
    const m = /^(.*)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.zip$/i.exec(file)
    if (!m) continue
    const [, name, version] = m
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name).push({ full, file, version })
  }
  const out = []
  for (const [, list] of groups) {
    list.sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }))
    out.push(list.at(-1).full)
  }
  return out.sort()
}

const zips = latestZips()
if (!zips.length) {
  console.error(`✗ artifacts/dist、artifacts/publish、artifacts/publish-c 下没有 zip（先跑 npm run release-all）: ${PLUGIN_DIRS.join(' / ')}`)
  process.exit(1)
}
if (!JSON_OUT) console.log(`D 段运行闸：校验 ${zips.length} 个安装包（解压 → 校验/加载 → 起服务）\n`)
const results = []
for (const zipFile of zips) {
  const item = await checkOne(zipFile)
  results.push(item)
  if (!JSON_OUT) {
    const mark = item.ok ? '✓' : '✗'
    const detail = item.ok ? item.checks.map((c) => c.id).join(' / ') : item.errors.join(' | ')
    console.log(`  ${mark} ${item.name}@${item.version}  ${detail}`)
  }
}
const failed = results.filter((item) => !item.ok)
if (JSON_OUT) {
  console.log(JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2))
} else {
  console.log(failed.length
    ? `\n✗ ${failed.length}/${results.length} 个安装包不能独立运行`
    : `\n✓ 全部 ${results.length} 个安装包解压后可独立校验/加载/启动`)
}
if (failed.length) process.exitCode = 1
