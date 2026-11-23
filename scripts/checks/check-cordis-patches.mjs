#!/usr/bin/env node
/**
 * Cordis patch 语法闸：每个 cordis.patch.yml 必须能被真实 YAML 解析器读成 patch 数组。
 *
 * 背景：dsh 用 YAML 解析 bundle patch；`name: @capyclaw/x` 在 YAML 里是非法标量
 * （@ 是保留指示符），`<!-- -->` 也不是注释。这类错误构建期不报，装进真实 profile
 * 才会变成 "skipping profile bundle"。这里用与 dsh 同规格的解析器把它挡在 CI。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SKIP = new Set(['node_modules', '.git', 'dist', 'archive', '.dsh', '.zcode'])
const files = []

function walk(dir) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) walk(full)
    } else if (entry.name === 'cordis.patch.yml') {
      files.push(full)
    }
  }
}

/* 与基石准入闸同范围：套件侧（A/projects、B/suites）与 D 镜像的 patch 同样要过语法闸。 */
for (const base of ['C/packages', 'B/official', 'A/projects', 'B/suites', 'D/official']) {
  const dir = path.join(ROOT, base)
  if (fs.existsSync(dir)) walk(dir)
}

const errors = []
for (const file of files) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/')
  let document
  try {
    document = parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    errors.push(`${rel}: YAML 解析失败 — ${error.message.split('\n')[0]}`)
    continue
  }
  if (!Array.isArray(document)) {
    errors.push(`${rel}: 顶层必须是 patch 数组`)
    continue
  }
  for (const [index, patch] of document.entries()) {
    if (!patch || typeof patch !== 'object') {
      errors.push(`${rel}: 第 ${index + 1} 项必须是 { insert: [...] } 或 { id, disabled: true }`)
      continue
    }
    // 禁用一条既有行（例如用替代实现顶掉内置插件）：形状锁死为 { id, disabled: true }，
    // 不允许顺带 insert，也不允许写别的字段 —— 否则到底关了什么、插了什么就看不出来了。
    if (patch.insert === undefined) {
      if (patch.disabled === undefined) {
        errors.push(`${rel}: 第 ${index + 1} 项必须是 { insert: [...] } 或 { id, disabled: true }`)
        continue
      }
      if (typeof patch.id !== 'string' || patch.id.length === 0) {
        errors.push(`${rel}: 第 ${index + 1} 项是禁用行，必须有字符串 id`)
      }
      if (patch.disabled !== true) {
        errors.push(`${rel}: 第 ${index + 1} 项的 disabled 只能是 true`)
      }
      for (const key of Object.keys(patch)) {
        if (key !== 'id' && key !== 'disabled') {
          errors.push(`${rel}: 第 ${index + 1} 项禁用行只接受 id 与 disabled（多出 ${key}）`)
        }
      }
      continue
    }
    if (!Array.isArray(patch.insert)) {
      errors.push(`${rel}: 第 ${index + 1} 项必须是 { insert: [...] } 或 { id, disabled: true }`)
      continue
    }
    for (const [row, entry] of patch.insert.entries()) {
      if (!entry || typeof entry.id !== 'string' || typeof entry.name !== 'string') {
        errors.push(`${rel}: insert[${row}] 必须有字符串 id 与 name`)
      }
    }
  }
}

if (errors.length) {
  console.error(`cordis patch 校验失败（${errors.length}）：`)
  for (const error of errors) console.error(`- ${error}`)
  process.exitCode = 1
} else {
  console.log(`cordis patch 校验通过：${files.length} 个文件全部可被 YAML 解析`)
}
