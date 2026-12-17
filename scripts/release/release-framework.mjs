#!/usr/bin/env node
/**
 * @capyclaw/framework 一条命令发版（默认干跑，不发布）。
 *
 * 为什么单独一条：框架包的发布方式和套件不同——套件由 version-sync 按版本拼装后发布，
 * 框架必须从 `artifacts/framework/package` 直接 `npm publish`（bundledDependencies 才能进 tarball）。
 * 之前没有任何命令覆盖这条路径，框架只能手工「拼装 → pack → 到处找验证脚本」。
 *
 * 步骤（顺序即失败即停）：
 *   1. assemble        重跑 npm run assemble:framework（成员行 + 依赖闭包 + bundledDependencies）
 *   2. check           跑 --check，产物必须与源码一致（sourceHash 覆盖成员文件内容）
 *   2b. gates           跑 npm run check（结构/契约/隐私/组件版本全套门禁）
 *   3. pack            `npm pack` 到 dist/framework/，记录 sha256 / 大小
 *   4. self-contained  把真实 tarball 的依赖闭包验一遍（框架包是分发件，装完不得回 registry）
 *   5. verify          真机 dsh/Cordis 三阶段激活：本地 tarball 装进干净 DSH_HOME（--fast 跳过）
 *   6. publish         仅当 --publish --confirm；同版本已存在时按 dist.integrity 比对字节
 *                      （一致 = 已发过，跳过；不一致 = 拒绝覆盖，需先升版本）
 *
 * 用法：
 *   npm run release:framework                          # 构建 + 打包 + 真机验证（不发布）
 *   npm run release:framework -- --fast                # 跳过真机验证（CI 里省网络/时间）
 *   npm run release:framework -- --publish --confirm   # 发布到 npm（不可逆，先确认）
 *   npm run release:framework -- --allow-dirty         # 开发调试：允许带未提交改动干跑
 *
 * 证据：dist/release/framework-<version>-<timestamp>.json。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const ARTIFACT = path.join(ROOT, 'artifacts', 'framework', 'package')
const DIST = path.join(ROOT, 'dist', 'release')

/** node 与 npm CLI 的绝对路径：不经 shell（路径里的空格不会被打断，Windows/Linux 同一写法）。 */
const NODE = process.execPath
const NPM_CLI = (() => {
  const bin = path.dirname(NODE)
  const candidates = [
    path.join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(bin, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  const found = candidates.find((candidate) => fs.existsSync(candidate))
  if (!found) throw new Error(`找不到 npm CLI（node 在 ${NODE}）`)
  return found
})()

const args = process.argv.slice(2)
const has = (flag) => args.includes(flag)
const valueOf = (flag) => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : null
}

const FAST = has('--fast')
const PUBLISH = has('--publish')
const CONFIRM = has('--confirm')
const ALLOW_DIRTY = has('--allow-dirty')

const run = (label, cmd, cmdArgs, options = {}) => {
  const started = Date.now()
  console.log(`\n== ${label} ==`)
  const result = spawnSync(cmd, cmdArgs, {
    cwd: options.cwd || ROOT,
    encoding: 'utf8',
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    shell: false,
    timeout: options.timeout || 3600000,
  })
  const secs = Math.round((Date.now() - started) / 1000)
  if (options.capture) {
    if (options.stdout !== false && result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
  }
  const ok = result.status === 0 && !result.error
  console.log(`（${label} ${ok ? '通过' : '失败'}，${secs}s）`)
  if (!ok) {
    const detail = String(result.stderr || result.stdout || result.error?.message || '').trim().slice(-4000)
    throw new Error(`${label} 失败\n${detail}`)
  }
  return { stdout: result.stdout || '', secs }
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

const main = async () => {
  if (PUBLISH && !CONFIRM) throw new Error('发布不可逆：--publish 必须同时给 --confirm（先干跑核对清单）。')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const evidence = { schemaVersion: 1, startedAt: new Date().toISOString(), commands: {}, checkpoints: {}, publish: { requested: PUBLISH, done: false } }

  // 0. 干净工作区：源码有未提交改动时发出去的包无法由提交复现；干跑调试可显式 --allow-dirty。
  if (!ALLOW_DIRTY) {
    const dirty = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ROOT, encoding: 'utf8' })
    if (dirty.status === 0 && String(dirty.stdout || '').trim()) {
      throw new Error(`工作区有未提交改动，拒绝据此拼装/发布（开发调试可加 --allow-dirty）：\n${String(dirty.stdout).trim()}`)
    }
  }

  // 1. assemble —— 产物永远由源码重算，不允许拿旧产物发版。
  evidence.commands.assemble = run('拼装框架', NODE, [path.join(ROOT, 'tooling/build/assemble-framework.mjs')])

  // 2. check —— 拼装必须幂等；不一致就停下，否则发出去的包和仓库对不上。
  evidence.commands.check = run('漂移检查', NODE, [path.join(ROOT, 'tooling/build/assemble-framework.mjs'), '--check'])

  // 2b. 全套门禁 —— 发布前必须与 CI 同口径；不再只靠 --check 一道。
  evidence.commands.gates = run('全量门禁', NODE, [NPM_CLI, 'run', 'check'])

  const pkg = readJson(path.join(ARTIFACT, 'package.json'))
  const meta = readJson(path.join(ARTIFACT, 'assemble.json'))
  evidence.framework = { name: pkg.name, version: pkg.version, sourceHash: meta.sourceHash, assembledAt: meta.assembledAt, members: pkg.bundledDependencies }
  console.log(`\n框架 ${pkg.name}@${pkg.version}（${pkg.bundledDependencies?.length ?? 0} 个 bundled 成员，sourceHash ${String(meta.sourceHash).slice(0, 12)}…）`)

  // 3. pack —— 先落盘 tarball；真机验证与最终发布用同一份字节。
  fs.mkdirSync(DIST, { recursive: true })
  const packed = run('打 tarball', NODE, [NPM_CLI, 'pack', '--json', '--pack-destination', DIST], { capture: true, stdout: false, cwd: ARTIFACT })
  const entry = JSON.parse(packed.stdout.slice(packed.stdout.indexOf('[')))[0]
  const tarball = path.join(DIST, entry.filename)
  console.log(`  ${entry.filename}（${entry.entryCount ?? '?'} 个文件）`)
  evidence.tarball = { path: path.relative(ROOT, tarball).replace(/\\/g, '/'), sha256: sha256(tarball), bytes: fs.statSync(tarball).size, files: entry.entryCount ?? entry.files?.length ?? null }

  // 4. self-contained —— 框架包与套件同一条闸：真实 npm pack 断言依赖闭包。
  evidence.commands.selfContained = run('自包含闸（框架包）', NODE, [path.join(ROOT, 'scripts/checks/check-self-contained.mjs'), '--framework'])

  // 5. verify —— 真机三阶段（干净 DSH_HOME、默认 web 底座、7 个已发布套件）。
  if (FAST) {
    evidence.verification = { skipped: true, reason: '--fast' }
    console.log('\n（--fast：跳过真机验证）')
  } else {
    const { verifyFrameworkDsh } = await import('../sandbox/verify-framework-dsh.mjs')
    const verified = await verifyFrameworkDsh({ root: ROOT, frameworkTarball: tarball, frameworkVersion: pkg.version })
    evidence.verification = { skipped: false, ok: verified.ok, summaryPath: verified.summaryPath, status: verified.status, failures: verified.failures, phases: verified.phases ? Object.keys(verified.phases) : [] }
    if (!verified.ok) throw new Error(`真机验证失败：${verified.summaryPath}`)
  }

  // 6. publish —— 版本已在 registry 上时按字节核对：一致则幂等跳过，不一致拒绝覆盖。
  const spec = `${pkg.name}@${pkg.version}`
  const graceMs = Number(process.env.CAPYCLAW_PUBLISH_GRACE_MS) || 900000
  const localIntegrity = `sha512-${createHash('sha512').update(fs.readFileSync(tarball)).digest('base64')}`
  const remoteVersion = spawnSync(NODE, [NPM_CLI, 'view', spec, 'version'], { cwd: ROOT, encoding: 'utf8' })
  const remoteText = `${remoteVersion.stdout || ''}\n${remoteVersion.stderr || ''}`
  if (remoteVersion.status !== 0 && !/E404|\b404\b|not found/i.test(remoteText)) {
    /* 网络/鉴权等非 404 失败不能当成「版本不存在」继续发布（否则可能撞上已存在版本）。 */
    throw new Error(`查询 registry 失败（不是 404，无法判断 ${spec} 是否已存在）：${remoteText.trim().slice(-1000)}`)
  }
  const exists = remoteVersion.status === 0 && String(remoteVersion.stdout).trim() === pkg.version
  evidence.registry = { spec, exists }

  if (PUBLISH && exists) {
    // 幂等重跑：同版本不可覆盖，但只要 registry 上的字节与本地验证过的 tarball 完全一致，
    // 就当作「已经发过」，照样落证据，不再发一次。
    const remoteIntegrity = spawnSync(NODE, [NPM_CLI, 'view', spec, 'dist.integrity'], { cwd: ROOT, encoding: 'utf8' })
    const published = String(remoteIntegrity.stdout).trim()
    evidence.publish.integrity = { registry: published || null, local: localIntegrity }
    evidence.publish.bytesMatch = published === localIntegrity
    if (!evidence.publish.bytesMatch) throw new Error(`${spec} 已在 npm 上且与本地 tarball 字节不一致，拒绝覆盖；请先升版本。`)
    console.log(`\n（registry 已有 ${spec}，字节与本地 tarball 一致：幂等重跑，不重复发布）`)
    evidence.commands.publish = { skipped: true, reason: 'already-published-same-bytes' }
    evidence.publish.done = true
  } else if (PUBLISH) {
    evidence.commands.publish = run('发布到 npm', NODE, [NPM_CLI, 'publish', tarball, '--access', 'public'], { capture: true, timeout: 1800000 })
    // npm 对新版本不是立刻可读（PUT 返回 202 "being processed"）：轮询到可见为止，再用 integrity
    // 证明发上去的字节就是本地验证过的那份（而不是别的构建）。传播可能十几分钟（0.1.1 实测），
    // 所以默认给 15 分钟；超时只说明「还没可见」，不代表发布被拒绝。
    const deadline = Date.now() + graceMs
    let visible = ''
    for (;;) {
      const probe = spawnSync(NODE, [NPM_CLI, 'view', spec, 'version'], { cwd: ROOT, encoding: 'utf8' })
      visible = probe.status === 0 ? String(probe.stdout).trim() : ''
      if (visible === pkg.version || Date.now() >= deadline) break
      await delay(5000)
    }
    evidence.publish.done = visible === pkg.version
    if (evidence.publish.done) {
      const remoteIntegrity = spawnSync(NODE, [NPM_CLI, 'view', spec, 'dist.integrity'], { cwd: ROOT, encoding: 'utf8' })
      evidence.publish.integrity = { registry: String(remoteIntegrity.stdout).trim() || null, local: localIntegrity }
      evidence.publish.bytesMatch = evidence.publish.integrity.registry === localIntegrity
      if (!evidence.publish.bytesMatch) throw new Error(`registry 上的 ${spec} 与本地验证过的 tarball 字节不一致（integrity 不符）`)
    } else {
      // PUT 已被接受、只是还没传播完：证据照落（pending=true），退出码非 0 提醒「还需要复核一次」。
      evidence.publish.pendingPropagation = true
    }
  } else {
    console.log(`\n（干跑：未发布。要发布请加 --publish --confirm）`)
  }

  evidence.finishedAt = new Date().toISOString()
  evidence.ok = PUBLISH ? Boolean(evidence.publish.done) : true
  const evidenceFile = path.join(DIST, `framework-${pkg.version}-${stamp}.json`)
  fs.writeFileSync(evidenceFile, `${JSON.stringify(evidence, null, 2)}\n`)
  if (PUBLISH && !evidence.publish.done) {
    throw new Error(`已把 ${spec} 提交给 registry（PUT 已接受），但 ${graceMs / 1000}s 内仍未可见：这是 npm 的异步传播延迟，不是发布失败。稍后 \`npm view ${spec} version\` 复核；证据已写 ${path.relative(ROOT, evidenceFile)}`)
  }
  console.log(`\n✓ ${PUBLISH ? '已发布' : '干跑完成'} ${spec}`)
  console.log(`  tarball   ${evidence.tarball.path}（${(evidence.tarball.bytes / 1024).toFixed(0)} KB，sha256 ${evidence.tarball.sha256.slice(0, 12)}…）`)
  console.log(`  证据      ${path.relative(ROOT, evidenceFile)}`)
  return evidence
}

main().then((evidence) => { process.exitCode = evidence.ok ? 0 : 1 }).catch((error) => {
  console.error(`\n✗ ${error.stack || error.message}`)
  process.exitCode = 1
})
