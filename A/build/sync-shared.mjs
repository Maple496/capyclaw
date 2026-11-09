#!/usr/bin/env node
/**
 * 公共件的「包依赖转发」生成器。
 *
 * 历史：workbench 的 server/shared/ 是公共插件源码的**构建期拷贝**，三个 bridge
 * 各存一份，升级时必然分叉（2026-11-07 就出现过 24/61 文件逐字节相同、30 个已漂移）。
 *
 * 现在：server/shared/*.mjs 只是**一行转发**——
 *
 *     export * from '@capyclaw/service-host/src'
 *
 * 实现只有一份（packages/ 下的包），workbench 侧保留稳定路径是为了不重写
 * 全部业务导入；等价于真正的包依赖，且 `--check` 仍可做漂移闸。
 *
 * 用法：
 *   node A/build/sync-shared.mjs --out <plugin>/server/shared --force
 *   node A/build/sync-shared.mjs --out <plugin>/server/shared --check
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')

/** 供应表唯一来源：build/supply.manifest.json（与 bridge-build 共用）。 */
const SUPPLY = JSON.parse(fs.readFileSync(path.join(HERE, 'supply.manifest.json'), 'utf8'))

/** [快照文件名, packages/ 下的源目录名]。目录名 = 包名去 scope（capyclaw-<base>）。 */
export const PUBLIC_SHARED = SUPPLY.publicShared

export const SHARED_KIT_FILES = SUPPLY.sharedKitFiles

/** 公共插件自带的包根级文件（service-host/src/tuning.mjs → shared/tuning.mjs）。 */
export const PUBLIC_PKG_ROOT_FILES = SUPPLY.publicPkgRootFiles

/** 快照清单文件名（写入与校验共用，避免字符串各写一份）。 */
export const SHARED_MANIFEST_FILE = 'SHARED_MANIFEST.json'

/** 包目录名 → npm 包名。 */
export function npmNameOfPackageDir(dir) {
  return '@capyclaw/' + String(dir).replace(/^capyclaw-/, '')
}

/** 公共插件快照 → 真实包导出路径。 */
export function sharedSpec(short, pkgDir) {
  return `${npmNameOfPackageDir(pkgDir)}/src`
}

/** plugin-kit 片段 → 导出子路径。 */
export function kitSpec(rel) {
  const clean = String(rel).replace(/\.m?js$/, '')
  return `@capyclaw/plugin-kit/${clean}`
}

/** 包根级文件（如 service-host/tuning.mjs）→ 导出子路径。 */
export function pkgRootSpec(pkgDir, rel) {
  const clean = String(rel).replace(/\.m?js$/, '')
  return `${npmNameOfPackageDir(pkgDir)}/${clean}`
}

/** 转发文件内容（确定性：哈希与 --check 都靠它）。 */
export function shimText(spec) {
  if (typeof spec !== 'string' || !spec.trim()) throw new Error('shimText: 缺少包说明符')
  return [
    '/** 由 build/sync-shared.mjs 生成：实现只存在于 ' + spec + '，此处零拷贝。 */',
    `export * from '${spec}'`,
    '',
  ].join('\n')
}

/**
 * 由供应表派生的「包内必须存在的快照文件」清单。
 * 新增公共插件只改 supply.manifest.json 的 publicShared，各项目的 required 自动跟随。
 */
export function sharedRequiredFiles(prefix = 'server/shared/') {
  return [
    ...PUBLIC_SHARED.map(([short]) => `${prefix}${short}.mjs`),
    `${prefix}${SHARED_MANIFEST_FILE}`,
  ]
}

/* 历史导出：曾经用于把包名导入改写成相对路径；现在导入的就是包，保留空实现兼容调用方。 */
export function rewriteSharedImports(text) {
  return String(text)
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

/**
 * @param {string} outDir 目标 server/shared 目录
 * @param {{ force?: boolean, check?: boolean, root?: string }} options
 * @returns {{ files: string[], changed: string[] }}
 */
export function syncSharedDir(outDir, { force = false, check = false, root = ROOT } = {}) {
  const files = []
  const changed = []
  const write = (rel, content) => {
    const dest = path.join(outDir, rel)
    const prev = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null
    if (prev === content) return
    changed.push(rel)
    if (check) return
    if (prev !== null && !force) {
      throw new Error(`目标已存在且内容不同: ${dest}（加 --force 覆盖）`)
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, content)
  }

  for (const [short, pkg] of PUBLIC_SHARED) {
    const spec = sharedSpec(short, pkg)
    write(`${short}.mjs`, shimText(spec))
  }
  for (const rel of SHARED_KIT_FILES) {
    write(path.join('kit', rel), shimText(kitSpec(rel)))
  }
  for (const [pkg, rel] of PUBLIC_PKG_ROOT_FILES) {
    write(rel, shimText(pkgRootSpec(pkg, rel)))
  }

  const manifest = {
    version: '0.2.0',
    mode: 're-export',
    packages: Object.fromEntries(PUBLIC_SHARED.map(([short, pkg]) => {
      const source = JSON.parse(fs.readFileSync(path.join(root, 'C/packages', pkg, 'package.json'), 'utf8'))
      const spec = sharedSpec(short, pkg)
      return [short, {
        package: source.name,
        version: source.version,
        apiVersion: source.dsh?.apiVersion || '1.0.0',
        spec,
        sha256: sha256(shimText(spec)),
      }]
    })),
    kit: Object.fromEntries(SHARED_KIT_FILES.map((rel) => {
      const spec = kitSpec(rel)
      return [rel, { spec, sha256: sha256(shimText(spec)) }]
    })),
    pkgRoot: Object.fromEntries(PUBLIC_PKG_ROOT_FILES.map(([pkg, rel]) => {
      const spec = pkgRootSpec(pkg, rel)
      return [`${pkg}/${rel}`, { spec, sha256: sha256(shimText(spec)) }]
    })),
  }
  write(SHARED_MANIFEST_FILE, JSON.stringify(manifest, null, 2) + '\n')

  if (check && changed.length) {
    throw new Error(`server/shared 不是最新，请运行 node A/build/sync-shared.mjs --out ${outDir} --force\n` + changed.join('\n'))
  }
  for (const [short] of PUBLIC_SHARED) files.push(`${short}.mjs`)
  for (const rel of SHARED_KIT_FILES) files.push(path.join('kit', rel))
  for (const [, rel] of PUBLIC_PKG_ROOT_FILES) files.push(rel)
  return { files, changed }
}

/* CLI */
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const arg = (name, fallback = '') => {
    const index = args.indexOf(name)
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback
  }
  const out = arg('--out')
  if (!out) {
    console.error('用法: node A/build/sync-shared.mjs --out <plugin>/server/shared [--force|--check]')
    process.exit(1)
  }
  try {
    const result = syncSharedDir(path.resolve(out), {
      force: args.includes('--force'),
      check: args.includes('--check'),
    })
    console.log(`✓ server/shared 包依赖转发已同步（${result.files.length} 个文件${result.changed.length ? `，更新 ${result.changed.length} 个` : '，无变化'}）`)
  } catch (error) {
    console.error(`✗ ${error.message}`)
    process.exit(1)
  }
}
