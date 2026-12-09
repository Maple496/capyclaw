#!/usr/bin/env node
/**
 * 套件组合（direct app 的一条命令）：底座展开 → 能力闭合 → 重新生成 cordis.patch.yml。
 *
 * 为什么需要它：`dsh-suite compose` 不认识「底座按名声明」（dsh-suite.json 的 base: [...]），
 * 对 direct app 会报「需要能力 host.http，但组合里没有提供者」。底座展开的唯一实现是
 * lib/manifest-base.mjs，组合的唯一实现是 @capyclaw/suite-kit 的 composeSuites；本文件不另造
 * 第三种语义，只把这两步按 `npm run assemble` 走的同一条路径接起来，让每个 app 的
 * `npm run suite:compose` 结果一致、都能跑通。
 *
 * 用法：
 *   node tooling/build/compose-suite.mjs layers/l3-suites/<id>          校验并重写 cordis.patch.yml
 *   node tooling/build/compose-suite.mjs layers/l3-suites/<id> --check  只校验，不写盘
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { composeSuites, loadSuiteManifest, renderCordisPatch } from '@capyclaw/suite-kit'

import { expandBasePackages } from './lib/manifest-base.mjs'

/**
 * 组合一个套件目录。不写盘。
 * @param {string} input 套件目录或 dsh-suite.json
 * @returns {{ ok: boolean, errors: string[], warnings: string[], dir: string, file: string,
 *            name: string, baseCount: number, manifest: object, composed: object, patch: string }}
 */
export function composeSuiteDir(input) {
  const loaded = loadSuiteManifest(input, { expand: false })
  const baseCount = Array.isArray(loaded.manifest.base) ? loaded.manifest.base.length : 0
  /* 展开会就地改写 manifest（base → packages），所以喂给它一份深拷贝。 */
  const manifest = JSON.parse(JSON.stringify(loaded.manifest))
  const expanded = expandBasePackages(manifest)
  const composed = composeSuites([{ manifest, dir: loaded.dir, file: loaded.file }])
  const errors = [...expanded.errors, ...composed.errors]
  const warnings = composed.warnings
  return {
    ok: expanded.ok && composed.ok,
    errors,
    warnings,
    dir: loaded.dir,
    file: loaded.file,
    name: loaded.manifest.name || loaded.file,
    baseCount,
    manifest,
    composed,
    patch: renderCordisPatch(composed.rows),
  }
}

/** 命令行入口：返回退出码（0 成功 / 1 组合冲突 / 2 用法错误），不直接 exit，便于测试。 */
export function runCli(argv, { stdout = console.log, stderr = console.error } = {}) {
  const positional = []
  let check = false
  for (const arg of argv) {
    if (arg === '--check') check = true
    else if (arg === '--help' || arg === '-h') {
      stdout('用法: node tooling/build/compose-suite.mjs <套件目录> [--check]\n  --check  只校验，不重写 cordis.patch.yml')
      return 0
    } else if (arg.startsWith('--')) {
      stderr(`✗ 未知参数：${arg}`)
      return 2
    } else positional.push(arg)
  }
  if (positional.length !== 1) {
    stderr('用法: node tooling/build/compose-suite.mjs <套件目录> [--check]')
    return 2
  }
  let result
  try {
    result = composeSuiteDir(path.resolve(positional[0]))
  } catch (error) {
    stderr(`✗ ${error.message}`)
    return 1
  }
  for (const warning of result.warnings) stdout(`! ${warning}`)
  for (const error of result.errors) stderr(`✗ ${error}`)
  if (!result.ok) {
    stderr(`✗ ${result.name} 组合存在冲突（能力没有提供者 / 版本不兼容 / 行冲突）`)
    return 1
  }
  if (!check) fs.writeFileSync(path.join(result.dir, 'cordis.patch.yml'), result.patch)
  stdout(`✓ ${result.name}：${result.composed.packages.length} 个包（含底座 ${result.baseCount} 个）、${result.composed.rows.length} 行，能力闭合${check ? '' : '，已重写 cordis.patch.yml'}`)
  return 0
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) process.exitCode = runCli(process.argv.slice(2))
