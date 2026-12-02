/**
 * 清单里的底座声明：`base: ["@capyclaw/tool-host", ...]`。
 *
 * 为什么要有这个字段 —— 依赖倒置。
 *
 * 底座包（service-host / tool-host / asset-service / editor-host / service-broker /
 * work-store）自己带着 dsh-suite.json 组件清单：它提供哪些能力、版本是多少，只有
 * 底座自己知道。过去套件在清单里**复述**这些内容（`provides.capabilities` 手抄一份），
 * 复述就会腐烂：2026-11-30 发现 capyclaw/rsp/mail/unkernel 四个套件把 tool-host 的
 * `tools.registry` 写成 1.1.0，而组件真源是 1.0.0；capyclaw 写 service-host ^0.1.14，
 * 包却是 ^0.1.12。
 *
 * 现在的规则只有一条：**套件按名字声明用到哪些底座，内容从底座自己的清单展开。**
 * 套件里再写 version/provides/path 直接报错（不在 packages 里出现，只在 base 里出现）。
 *
 * 展开结果与手写条目同形（role/version/path/provides），后续步骤（组合、拼装、闸门）
 * 无需知道 base 的存在；拼装产物里 base 已经变成普通 packages 条目。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { basePackageDir, isBasePackage } from '../base.mjs'

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 底座自己的组件清单（可能不存在：纯库如 foundation 没有能力声明）。 */
export function baseComponentEntry(name) {
  if (!isBasePackage(name)) throw new Error(`unknown base package: ${name}`)
  const dir = basePackageDir(name)
  const file = path.join(dir, 'dsh-suite.json')
  const manifest = readJson(file)
  if (!manifest) return null
  const entries = Object.entries(manifest.packages || {})
  const own = entries.find(([pkgName]) => pkgName === name) || (entries.length === 1 ? entries[0] : null)
  if (!own) throw new Error(`${file}: 组件清单里找不到 ${name}`)
  return { dir, entry: own[1] }
}

/**
 * 把 manifest.base 展开成 manifest.packages 条目；原地改写并删除 base 字段。
 *
 * 返回 { ok, errors }：未知底座、底座没有能力清单、与显式 packages 冲突都算错误。
 */
export function expandBasePackages(manifest) {
  const errors = []
  const names = Array.isArray(manifest.base) ? manifest.base : []
  const expandedNames = []
  if (!names.length) {
    delete manifest.base
    return { ok: true, errors, names: expandedNames }
  }
  const packages = manifest.packages && typeof manifest.packages === 'object' ? manifest.packages : {}
  for (const name of names) {
    if (typeof name !== 'string' || !name) {
      errors.push('base 必须是包名字符串数组')
      continue
    }
    if (!isBasePackage(name)) {
      errors.push(`base 里的 ${name} 不是登记的底座包（见 tooling/build/base.mjs 的 BASE_PACKAGES）`)
      continue
    }
    if (packages[name]) {
      errors.push(`底座 ${name} 不得在 packages 里重复声明（能力与版本由底座自己拥有，只能写进 base）`)
      continue
    }
    const own = baseComponentEntry(name)
    if (!own) {
      errors.push(`底座 ${name} 没有组件清单（layers 下缺 dsh-suite.json），无法展开 provides`)
      continue
    }
    packages[name] = {
      role: own.entry.role,
      version: own.entry.version,
      /* 绝对路径：拼装时按「落在 BASE_ROOT 内」识别为底座，不拷进 app 目录。 */
      path: own.dir,
      ...(own.entry.provides ? { provides: own.entry.provides } : {}),
      ...(own.entry.requires ? { requires: own.entry.requires } : {}),
    }
    expandedNames.push(name)
  }
  manifest.packages = packages
  delete manifest.base
  return { ok: errors.length === 0, errors, names: expandedNames }
}