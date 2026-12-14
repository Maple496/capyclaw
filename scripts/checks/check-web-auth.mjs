#!/usr/bin/env node
/**
 * 宿主路由鉴权闸：`webServer.register()` 必须显式声明 `auth`。
 *
 * 背景（DSH 0.2.2-rc.2 的 connection-page-peer 变更）：`WebServer.register()` 不写 `auth` 时
 * 默认按 `'required'` 校验桌面凭据 cookie；capyclaw 的桥客户端（套件 MCP sidecar 的 fetch、
 * 工具侧 loopback 调用）拿不到该 cookie ⇒ 所有嵌入式路由 401 unauthorized。2026-12-14 升级到
 * 0.3.0-rc.1 后 ppt/canvas 桥全灭、工具链反复重试，就是这一条。
 *
 * 规则只有一条：**真派发的注册点必须写 `auth: 'anonymous'`（或显式的 required/deny/函数）**。
 * 探测性注册（`handler` 是空箭头 `() => {}`、注册后立刻 dispose、从不派发）不要求声明。
 *
 * 例外表留空：本闸不接受"先不写、以后补"的豁免；新增派发路由就该写明策略。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'artifacts', 'test', 'coverage', 'bench', 'archive'])
const REGISTER_RE = /\b(?:webServer|web)\.register\s*\(/g
/** 探测性注册：空箭头 handler，注册后立即释放，永不派发请求。 */
const PROBE_RE = /handler\s*:\s*(?:\([^)]*\)|[\w$]+)\s*=>\s*\{\s*\}/u

/** 把注释内容抹成空格（保留换行，行号不变），避免文档里的示例被当成真注册点。 */
function blankComments(source) {
  const chars = source.split('')
  let quote = null
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '/' && chars[i + 1] === '/') {
      while (i < chars.length && chars[i] !== '\n') { chars[i] = ' '; i++ }
      continue
    }
    if (ch === '/' && chars[i + 1] === '*') {
      chars[i] = ' '; chars[i + 1] = ' '; i += 2
      while (i < chars.length && !(chars[i] === '*' && chars[i + 1] === '/')) {
        if (chars[i] !== '\n') chars[i] = ' '
        i++
      }
      if (i < chars.length) { chars[i] = ' '; chars[i + 1] = ' ' }
      i++
    }
  }
  return chars.join('')
}

function balancedCall(text, openParen) {
  let depth = 0
  let quote = null
  for (let i = openParen; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '/' && text[i + 1] === '/') { const nl = text.indexOf('\n', i); i = nl === -1 ? text.length : nl; continue }
    if (ch === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); i = end === -1 ? text.length : end + 1; continue }
    if (ch === '(') depth++
    else if (ch === ')') { depth--; if (depth === 0) return text.slice(openParen, i + 1) }
  }
  return text.slice(openParen)
}

/**
 * 检查一段源码里的所有注册点。
 * @param {string} source 源码文本
 * @returns {Array<{ index: number, call: string, reason: string }>} 未声明策略的注册点
 */
export function inspectSource(source) {
  const errors = []
  const text = blankComments(source)
  REGISTER_RE.lastIndex = 0
  for (const match of text.matchAll(REGISTER_RE)) {
    const openParen = match.index + match[0].length - 1
    const call = balancedCall(text, openParen)
    if (!/^\s*\(\s*\{/.test(call)) continue /* 传变量/数组等非字面量形态，由运行时测试兜底 */
    if (/\bauth\s*:/.test(call)) continue
    if (PROBE_RE.test(call)) continue
    const line = text.slice(0, match.index).split('\n').length
    errors.push({ index: match.index, call, reason: `line ${line}: register() 未声明 auth 策略` })
  }
  return errors
}

function walk(dir, out) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walk(full, out)
    } else if (/\.(?:mjs|cjs|js)$/.test(entry.name)) {
      out.push(full)
    }
  }
}

/**
 * 扫全仓。
 * @returns {{ errors: string[], scanned: number }}
 */
export function scan() {
  const targets = []
  walk(path.join(ROOT, 'layers'), targets)
  const errors = []
  for (const file of targets) {
    let source
    try { source = fs.readFileSync(file, 'utf8') } catch { continue }
    if (!source.includes('.register(')) continue
    for (const finding of inspectSource(source)) {
      errors.push(`${path.relative(ROOT, file).split(path.sep).join('/')}: ${finding.reason}`)
    }
  }
  return { errors, scanned: targets.length }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { errors, scanned } = scan()
  if (errors.length > 0) {
    console.error('✗ 宿主路由缺 auth 策略（DSH 0.2.2+ 默认 required，桥客户端无 cookie ⇒ 401）：')
    for (const line of errors) console.error(`  ${line}`)
    process.exit(1)
  }
  console.log(`✓ 宿主路由鉴权声明齐全（扫描 ${scanned} 个源文件）`)
}
