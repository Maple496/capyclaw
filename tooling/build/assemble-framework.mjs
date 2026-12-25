#!/usr/bin/env node
/**
 * 框架装配 —— 把「一个环境框架包」拼出来。
 *
 * 框架不是 app：它没有工作台、没有 skill，只是把**非 app 的全部环境**（基建服务 +
 * 桌面外壳 + 环境管理器）收进一个可安装的 bundle。装配做四件事：
 *
 *   1. 成员行汇总：每个成员包自己的 `cordis.patch.yml` 是它那一行的唯一来源；
 *      本脚本只做合并与冲突检测（同 id 必须同 name/config），不手抄行。
 *   2. 成员内嵌：成员目录拷进 `<产物>/node_modules/<包名>`，剥掉 `dsh.bundle`
 *      并标 `dsh.member`——成员不能被当成独立 bundle 再启用一次。
 *   3. 自包含：复用 plugin-kit 的 makeSelfContained 求依赖闭包并写
 *      bundledDependencies（npm 只有这条路能把 node_modules 打进 tarball）。
 *   4. 指纹：assemble.json 记 sourceHash（声明 + README + 成员与其依赖闭包内每个本地包的
 *      patch 原文**与全部文件内容**），`--check` 用它判断产物是否落后于源码——成员或闭包内
 *      的底座包只改代码、没升版本也能查出来。
 *
 * 用法：
 *   node tooling/build/assemble-framework.mjs           拼装（写 cordis.patch.yml 与产物）
 *   node tooling/build/assemble-framework.mjs --check   只校验，不写盘；漂移时退出码 1
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse as parseYaml } from 'yaml'

import { makeSelfContained } from '@capyclaw/plugin-kit/packaging/self-contained'
import { renderCordisPatch } from '@capyclaw/suite-kit'
import { buildTimestamp } from './lib/repro.mjs'

import { BASE_LAYERS, REPO_ROOT } from './base.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const FRAMEWORK_DIR = path.join(REPO_ROOT, 'layers', 'l0-foundation', 'capyclaw-framework')
export const FRAMEWORK_OUT = path.join(REPO_ROOT, 'artifacts', 'framework', 'package')

/** 不进产物的目录：运行时状态、VCS、测试、缓存。注意不能跳 dist（第三方依赖常用）。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.github', 'test', 'tests', '__tests__',
  'coverage', '.host', '__pycache__', '.cache', '.temp-pack',
])

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const from = path.join(src, entry.name)
    const to = path.join(dst, entry.name)
    if (entry.isDirectory()) copyTree(from, to)
    else if (entry.isFile()) fs.copyFileSync(from, to)
  }
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** 成员自己那一行（或多行）：只认 `- insert:` 下的条目，顺序即声明顺序。 */
function memberRows(dir) {
  const file = path.join(dir, 'cordis.patch.yml')
  if (!fs.existsSync(file)) return []
  const doc = parseYaml(fs.readFileSync(file, 'utf8'))
  const ops = Array.isArray(doc) ? doc : doc ? [doc] : []
  const rows = []
  for (const op of ops) {
    for (const row of Array.isArray(op?.insert) ? op.insert : []) {
      if (!row?.id || !row?.name) throw new Error(`${dir}/cordis.patch.yml: insert 行缺少 id 或 name`)
      rows.push({
        id: row.id,
        name: row.name,
        ...(row.config === undefined ? {} : { config: row.config }),
        ...(row.disabled === undefined ? {} : { disabled: row.disabled }),
      })
    }
  }
  return rows
}

/**
 * 框架底座行：由 framework 包 `dsh.framework.baseRows` 声明（框架自带的基础服务行，
 * 不依赖额外声明包）。与成员行同 id 时 name/config 必须完全一致，冲突即报错。
 */
function loadBaseRows(declaration) {
  const raw = declaration?.dsh?.framework?.baseRows
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error(`${FRAMEWORK_DIR}/package.json: dsh.framework.baseRows 必须是数组`)
  return raw.map((row) => {
    if (!row?.id || !row?.name) throw new Error(`${FRAMEWORK_DIR}/package.json: baseRows 行缺少 id 或 name`)
    return {
      id: row.id,
      name: row.name,
      ...(row.config === undefined ? {} : { config: row.config }),
      ...(row.disabled === undefined ? {} : { disabled: row.disabled }),
    }
  })
}

/** 汇总底座行与全部成员的行：同 id 必须完全一致，否则报错（两处真相 = 事故形状）。 */
function collectRows(members, baseRows = []) {
  const owners = new Map()
  const errors = []
  for (const row of baseRows) {
    if (owners.has(row.id)) errors.push(`底座行重复：${row.id}`)
    else owners.set(row.id, { row, owner: 'framework baseRows' })
  }
  for (const member of members) {
    for (const row of memberRows(member.dir)) {
      const current = owners.get(row.id)
      if (!current) {
        owners.set(row.id, { row, owner: member.name })
        continue
      }
      if (current.row.name !== row.name || stable(current.row.config) !== stable(row.config)) {
        errors.push(
          `行 ${row.id} 冲突：${current.owner} 声明 ${current.row.name}`
          + `，${member.name} 声明 ${row.name}（同 id 必须同 name/config）`,
        )
      }
    }
  }
  return { rows: [...owners.values()].map((item) => item.row), errors }
}

function stripMember(targetDir, pkg) {
  const next = { ...pkg }
  delete next.scripts
  delete next.devDependencies
  delete next.bundledDependencies
  const dsh = { ...(next.dsh || {}) }
  delete dsh.bundle
  dsh.member = true
  next.dsh = dsh
  writeJson(path.join(targetDir, 'package.json'), next)
}

/** 成员目录里会进产物的每个文件：[相对路径, 内容摘要]，与 copyTree 同一跳过规则。 */
const readmeFile = (dir) => path.join(dir, 'README.md')

function memberFiles(dir, rel = '') {
  const rows = []
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const child = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) rows.push(...memberFiles(dir, child))
    else if (entry.isFile()) rows.push([child, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, child))).digest('hex')])
  }
  return rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

/**
 * 源指纹 = 进产物的全部内容：声明、README、每个成员的 patch **与文件内容**。
 * 只看「成员名 + 版本」不够——成员代码改了却没升版本时，--check 必须能看出产物落后。
 */
/**
 * 成员的本地依赖闭包：成员声明的 @capyclaw/* 依赖（递归）只要在 layers 里能解析到源目录，
 * 就属于「源码改了产物就该重拼」的范围。只哈希 dsh.framework.members 会漏掉 foundation /
 * plugin-kit / tool-host 这些被依赖拉进来的底座包——改它们时 --check 仍报绿。
 */
function closureOf(members) {
  const byName = new Map()
  const queue = [...members]
  while (queue.length) {
    const item = queue.shift()
    if (byName.has(item.name)) continue
    byName.set(item.name, item)
    for (const dep of Object.keys(item.pkg.dependencies || {})) {
      if (byName.has(dep)) continue
      const dir = resolveMemberDir(dep)
      if (!dir) continue
      queue.push({ name: dep, dir, pkg: readJson(path.join(dir, 'package.json')) })
    }
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function sourceHash({ declaration, members, closure }) {
  const readme = readmeFile(FRAMEWORK_DIR)
  const payload = {
    name: declaration.name,
    version: declaration.version,
    declaration: Object.fromEntries(['description', 'type', 'dsh', 'meta', 'files', 'engines', 'author', 'license', 'publishConfig']
      .filter((key) => declaration[key] !== undefined).map((key) => [key, declaration[key]])),
    readme: fs.existsSync(readme) ? fs.readFileSync(readme, 'utf8') : null,
    members: members.map((member) => ({
      name: member.name,
      version: member.pkg.version,
      patch: fs.existsSync(path.join(member.dir, 'cordis.patch.yml'))
        ? fs.readFileSync(path.join(member.dir, 'cordis.patch.yml'), 'utf8')
        : null,
      files: memberFiles(member.dir),
    })),
    closure: closure.map((member) => ({
      name: member.name,
      version: member.pkg.version,
      patch: fs.existsSync(path.join(member.dir, 'cordis.patch.yml'))
        ? fs.readFileSync(path.join(member.dir, 'cordis.patch.yml'), 'utf8')
        : null,
      files: memberFiles(member.dir),
    })),
  }
  return crypto.createHash('sha256').update(stable(payload)).digest('hex')
}

/** 产物目录里除 package.json（装配时会 strip 重写）外的文件哈希，用于 --check 发现内容被删改。 */
function artifactFiles(dir) {
  return memberFiles(dir).filter(([rel]) => rel !== 'package.json')
}

function sourceFiles(dir) {
  return memberFiles(dir).filter(([rel]) => rel !== 'package.json')
}

/**
 * 成员目录索引：不猜目录名（`@capyclaw/capyclaw-workbench` 的目录是 `capyclaw/workbench`），
 * 而是扫框架各层（含一层子目录，如工作台子包），
 * 以 package.json 的 name 建 name → dir 的索引。
 */
let PACKAGE_INDEX = null

function packageIndex() {
  if (PACKAGE_INDEX) return PACKAGE_INDEX
  const index = new Map()
  const remember = (dir) => {
    const file = path.join(dir, 'package.json')
    if (!fs.existsSync(file)) return
    try {
      const { name } = readJson(file)
      if (name && !index.has(name)) index.set(name, dir)
    } catch {
      /* 坏 package.json 不参与索引 */
    }
  }
  for (const layer of [...BASE_LAYERS, 'l4-shell']) {
    const layerDir = path.join(REPO_ROOT, 'layers', layer)
    if (!fs.existsSync(layerDir)) continue
    for (const entry of fs.readdirSync(layerDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(layerDir, entry.name)
      remember(dir)
      for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
        if (child.isDirectory() && !SKIP_DIRS.has(child.name)) remember(path.join(dir, child.name))
      }
    }
  }
  PACKAGE_INDEX = index
  return index
}

function resolveMemberDir(name) {
  return packageIndex().get(name) || null
}

function loadMembers(declaration) {
  const names = declaration?.dsh?.framework?.members
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error(`${path.join(FRAMEWORK_DIR, 'package.json')}: 缺少 dsh.framework.members`)
  }
  const seen = new Set()
  return names.map((name) => {
    if (seen.has(name)) throw new Error(`dsh.framework.members 重复：${name}`)
    seen.add(name)
    const dir = resolveMemberDir(name)
    if (!dir) throw new Error(`成员 ${name} 解析不到实体目录（layers/{l0..l4}/* 或 layers/*）`)
    /**
     * app 套件永远不进环境框架（用户规则：apps 独立安装）。
     * 这里用结构判据而不是名单：带 app 声明的包不许当框架成员，
     * 否则「大套件」的形状会从后门回来，而且 app 的启用/停用会被框架绑死。
     */
    const rel = path.relative(REPO_ROOT, dir).split(path.sep).join('/')
    if (fs.existsSync(path.join(dir, 'capyclaw.app.json'))) {
      throw new Error(`成员 ${name} 带 app 声明（${rel}/capyclaw.app.json）：app 套件保持独立安装`)
    }
    return { name, dir, pkg: readJson(path.join(dir, 'package.json')) }
  })
}

/**
 * @param {{check?:boolean, quiet?:boolean}} [options]
 */
export function assembleFramework({ check = false, quiet = false } = {}) {
  const declFile = path.join(FRAMEWORK_DIR, 'package.json')
  const declaration = readJson(declFile)
  const members = loadMembers(declaration)
  const baseRows = loadBaseRows(declaration)
  const baseMembers = baseRows.map((row) => {
    const dir = resolveMemberDir(row.name)
    if (!dir) throw new Error(`底座行 ${row.id} 的包 ${row.name} 解析不到实体目录（layers/{l0..l4}/*）`)
    return { name: row.name, dir, pkg: readJson(path.join(dir, 'package.json')) }
  })
  const closure = closureOf([...members, ...baseMembers])

  const { rows, errors } = collectRows(members, baseRows)
  if (errors.length) throw new Error(`框架行冲突：\n- ${errors.join('\n- ')}`)

  const patchText = [
    '# 由 tooling/build/assemble-framework.mjs 生成，不要手改：',
    '# 行的唯一来源是每个成员包自己的 cordis.patch.yml，本文件只是汇总。',
    '# 改成员/底座行请改 package.json 的 dsh.framework.members|baseRows 或成员包本身，然后重跑 npm run assemble:framework。',
    '',
    renderCordisPatch(rows, { header: false }),
  ].join('\n')
  const patchFile = path.join(FRAMEWORK_DIR, 'cordis.patch.yml')
  const hash = sourceHash({ declaration, members, closure })

  if (check) {
    const problems = []
    if (!fs.existsSync(path.join(FRAMEWORK_OUT, 'assemble.json'))) {
      problems.push(`从未拼装：${path.relative(REPO_ROOT, FRAMEWORK_OUT)}`)
    } else {
      const meta = readJson(path.join(FRAMEWORK_OUT, 'assemble.json'))
      if (meta.sourceHash !== hash) problems.push('产物落后于源码（sourceHash 不一致，重跑 npm run assemble:framework）')
      for (const member of members) {
        if (!fs.existsSync(path.join(FRAMEWORK_OUT, 'node_modules', member.name, 'package.json'))) {
          problems.push(`产物缺成员：${member.name}`)
        }
      }
      for (const pkg of closure) {
        const dir = path.join(FRAMEWORK_OUT, 'node_modules', pkg.name)
        const pkgFile = path.join(dir, 'package.json')
        if (!fs.existsSync(pkgFile)) {
          problems.push(`产物缺依赖闭包成员：${pkg.name}`)
          continue
        }
        const artifactPkg = readJson(pkgFile)
        if (artifactPkg.version !== pkg.pkg.version) {
          problems.push(`产物内 ${pkg.name} 版本 ${artifactPkg.version} 与源 ${pkg.pkg.version} 不一致`)
        }
        /* 内容指纹：package.json 已被 stripMember 改写故跳过；其余文件必须与源逐文件一致。 */
        if (stable(artifactFiles(dir)) !== stable(sourceFiles(pkg.dir))) {
          problems.push(`产物内 ${pkg.name} 的文件内容与源不一致（重跑 npm run assemble:framework）`)
        }
      }
      const bundled = readJson(path.join(FRAMEWORK_OUT, 'package.json')).bundledDependencies || []
      const missing = closure.filter((member) => !bundled.includes(member.name)).map((member) => member.name)
      if (missing.length) problems.push(`bundledDependencies 缺成员：${missing.join(', ')}`)
    }
    const currentPatch = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : null
    if (currentPatch !== patchText) problems.push('cordis.patch.yml 与成员 patch 不一致（重跑 npm run assemble:framework）')
    for (const problem of problems) console.error(`✗ ${problem}`)
    if (!problems.length && !quiet) {
      console.log(`✓ 框架产物是最新的（${members.length} 个成员 + 依赖闭包共 ${closure.length} 个本地包、${rows.length} 行；${hash.slice(0, 12)}…）`)
    }
    return { ok: problems.length === 0, problems, hash, rows: rows.length, members: members.length, closure: closure.length }
  }

  /* 1. 源码侧 patch：让「声明了哪些行」在 git 里看得见（与套件 compose 同一约定）。 */
  fs.writeFileSync(patchFile, patchText)

  /* 2. 清空产物内容、保留目录本身（删目录重建会让 DSH 下次 toggle 判 package-moved）。 */
  fs.mkdirSync(FRAMEWORK_OUT, { recursive: true })
  for (const name of fs.readdirSync(FRAMEWORK_OUT)) {
    fs.rmSync(path.join(FRAMEWORK_OUT, name), { recursive: true, force: true })
  }

  /* 3. 外壳 + 成员。 */
  const outPkg = {
    name: declaration.name,
    version: declaration.version,
    description: declaration.description,
    type: declaration.type || 'module',
    dsh: declaration.dsh,
    meta: declaration.meta,
    files: declaration.files,
    engines: declaration.engines,
    author: declaration.author,
    license: declaration.license,
    publishConfig: declaration.publishConfig,
    dependencies: {
      ...Object.fromEntries(baseMembers.map((member) => [member.name, `^${member.pkg.version}`])),
      ...Object.fromEntries(members.map((member) => [member.name, `^${member.pkg.version}`])),
    },
  }
  writeJson(path.join(FRAMEWORK_OUT, 'package.json'), outPkg)
  writeJson(path.join(FRAMEWORK_OUT, 'framework.json'), {
    version: 1,
    name: declaration.name,
    frameworkVersion: declaration.version,
    members: members.map((member) => ({ name: member.name, version: member.pkg.version })),
    rows,
  })
  fs.copyFileSync(patchFile, path.join(FRAMEWORK_OUT, 'cordis.patch.yml'))
  const readme = readmeFile(FRAMEWORK_DIR)
  if (fs.existsSync(readme)) fs.copyFileSync(readme, path.join(FRAMEWORK_OUT, 'README.md'))

  for (const member of members) {
    const target = path.join(FRAMEWORK_OUT, 'node_modules', member.name)
    copyTree(member.dir, target)
    stripMember(target, readJson(path.join(target, 'package.json')))
    if (!quiet) console.log(`  ✓ 成员 ${member.name}@${member.pkg.version}`)
  }

  /* 4. 依赖闭包自包含：成员自己的依赖（含行里引用、但不在 members 的底座包）一起进包。 */
  const vendored = makeSelfContained({ stagingDir: FRAMEWORK_OUT, root: REPO_ROOT, verbose: !quiet })

  /* 5. 硬闸：成员必须真的在包内，且进得了 tarball。 */
  const problems = []
  for (const member of members) {
    if (!fs.existsSync(path.join(FRAMEWORK_OUT, 'node_modules', member.name, 'package.json'))) {
      problems.push(`成员未进入产物：${member.name}`)
    }
    if (!vendored.bundled.includes(member.name)) problems.push(`成员不在 bundledDependencies：${member.name}`)
  }
  /**
   * 行 → 实体的硬闸：patch 里每一行的 name 必须真的在产物 node_modules 里。
   * 兼容写在成员 patch 里、但实体来自依赖闭包的底座包（如 foundation/tool-host）；
   * 只校验「能不能解析到」，不要求它一定是成员——否则底座行会被误判。
   */
  for (const row of rows) {
    const dir = path.join(FRAMEWORK_OUT, 'node_modules', row.name)
    if (!fs.existsSync(path.join(dir, 'package.json'))) {
      problems.push(`行 ${row.id} 指向的 ${row.name} 不在产物 node_modules（装完会找不到插件）`)
    }
  }
  if (vendored.missing.length) problems.push(`依赖未解析：${vendored.missing.join(', ')}`)
  if (problems.length) throw new Error(`框架装配失败：\n- ${problems.join('\n- ')}`)

  /* 6. 指纹。 */
  writeJson(path.join(FRAMEWORK_OUT, 'assemble.json'), {
    version: 1,
    framework: declaration.name,
    frameworkVersion: declaration.version,
    assembledAt: buildTimestamp(),
    sourceHash: hash,
    members: members.map((member) => member.name),
    rows: rows.map((row) => row.id),
    dependencies: vendored.bundled,
  })

  if (!quiet) {
    console.log(
      `✓ ${declaration.name}@${declaration.version} 装配完成 → ${path.relative(REPO_ROOT, FRAMEWORK_OUT)}`,
    )
    console.log(
      `  成员 ${members.length} 个；行 ${rows.length} 条；依赖 ${vendored.bundled.length} 个；`
      + `源指纹 ${hash.slice(0, 12)}…`,
    )
  }
  return { ok: true, problems: [], hash, rows: rows.length, members: members.length, closure: closure.length, vendored }
}

function main(argv) {
  const check = argv.includes('--check')
  try {
    const result = assembleFramework({ check })
    if (check) return result.ok ? 0 : 1
    return 0
  } catch (error) {
    console.error(`✗ ${error.message}`)
    return 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
