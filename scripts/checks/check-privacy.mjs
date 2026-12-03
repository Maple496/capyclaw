#!/usr/bin/env node
/**
 * 隐私闸：开源仓库里不允许出现「本机私有信息」。
 *
 * 目标不是抓全世界的 secret，而是守住三条已经在 2026-12-03 审计中踩过的线：
 *   1. 本机绝对路径（Windows 用户目录 / POSIX home）
 *   2. 真实个人邮箱 / 真实局域网地址出现在测试、文档、示例里；
 *   3. 私钥、npm/GitHub/AWS/Slack/sk- 形式的凭据被误提交。
 *
 * 只扫描 git 索引里的文件（与 CI 的 DSH_VISIBILITY_STRICT 口径一致）：
 * 未跟踪的本地草稿、生成物、截图不参与判定；它们该被 .gitignore 挡住。
 *
 * 用法：node scripts/checks/check-privacy.mjs [--all]
 *   --all  连「警告级」也当失败（本地自查用；CI 默认只卡错误级）。
 *
 * 新增豁免必须写清楚理由：在 EXEMPT 里按「文件 + 规则」放行，不要放宽正则。
 */
import { spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'

const SELF = 'scripts/checks/check-privacy.mjs'
const STRICT = process.argv.includes('--all')
const MAX_BYTES = 2 * 1024 * 1024

const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf',
  '.zip', '.gz', '.tgz', '.7z', '.rar', '.jar',
  '.exe', '.dll', '.node', '.wasm', '.so', '.dylib',
  '.woff', '.woff2', '.ttf', '.otf',
  '.mp4', '.webm', '.mov', '.h264', '.bin',
  '.db', '.ldb', '.sqlite', '.sqlite3', '.dat',
  '.pptx', '.docx', '.xlsx', '.cpuprofile',
])

// 第三方随源码分发的目录：里面的上游作者信息不是本项目隐私，只查错误级（密钥/私钥）。
const VENDOR_PREFIXES = ['research/', 'mirror/', 'archive/']

// 文档与测试里的示例地址不逐条报；错误级规则不受此限制。
const WARN_QUIET_PREFIXES = ['docs/', 'research/', 'archive/', 'mirror/', 'evolution/']

const RULES = [
  {
    id: 'private-key', level: 'error', mask: true,
    re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/,
    hint: '私钥块',
  },
  {
    id: 'npm-token', level: 'error', mask: true,
    re: /\bnpm_[A-Za-z0-9]{36}\b/,
    hint: 'npm 访问令牌',
  },
  {
    id: 'github-token', level: 'error', mask: true,
    re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
    hint: 'GitHub 令牌',
  },
  {
    id: 'aws-key', level: 'error', mask: true,
    re: /\bAKIA[0-9A-Z]{16}\b/,
    hint: 'AWS access key',
  },
  {
    id: 'slack-token', level: 'error', mask: true,
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
    hint: 'Slack 令牌',
  },
  {
    id: 'sk-key', level: 'error', mask: true,
    re: /\bsk-[A-Za-z0-9_-]{20,}\b/,
    hint: 'sk- 形式的密钥',
    // 测试夹具里的顺序字母串与显式 fake 值，不是真凭据。
    allowLine: /\bsk-(?:test|fake|dummy|abcdefghijklmnopqrstuvwx)\b/,
  },
  {
    id: 'windows-home', level: 'error',
    re: /[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}(?!tester\b|Public\b|public\b|user\b|runneradmin\b|WDAGUtilityAccount\b|Default\b|bob\b|alice\b|someone\b|me\b|x\b|example\b)[A-Za-z0-9._-]+[\\/]/,
    hint: 'Windows 用户目录绝对路径（改用环境变量 / 相对路径 / os.homedir()）',
  },
  {
    id: 'qq-mail', level: 'error', mask: true,
    // 邮箱在源码里拼出来，避免隐私闸自己成为「明文邮箱」的样板。
    re: new RegExp('\\b' + Buffer.from('MTE2NDU1NTYzN0BxcS5jb20=', 'base64').toString() + '\\b', 'i'),
    hint: '真实个人邮箱',
  },
  {
    id: 'lan-ip', level: 'error', mask: true,
    re: /\b192\.168\.1\.38\b/,
    hint: '真实局域网地址',
  },
  {
    id: 'posix-home', level: 'warn',
    re: /\/(?:Users|home)\/(?!tester\b|user\b|shared\b|runner\b|me\b|alice\b|bob\b|example\b)[A-Za-z0-9._-]+\//,
    hint: 'POSIX 用户目录绝对路径',
  },
  {
    id: 'private-ip', level: 'warn', mask: true,
    re: /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/,
    hint: '内网地址（确认是示例，不是真实设备）',
    // 文档/示例里长期使用的占位地址，不逐条报。
    allowMatch: /^(?:192\.168\.1\.1|192\.168\.1\.5|192\.168\.1\.10|192\.168\.1\.20|192\.168\.1\.100|192\.168\.0\.1|10\.0\.0\.1|10\.0\.0\.2|172\.16\.0\.1)$/,
  },
]

// 文件 + 规则 的显式豁免；每条都要有理由。
const EXEMPT = [
  // 闸自身：正则与豁免表里必然出现模式原文。
  { file: SELF, rule: '*' },
]

function exempt(file, rule) {
  return EXEMPT.some((e) => (e.file === file && (e.rule === '*' || e.rule === rule)))
}

function trackedFiles() {
  // 不用 stdout 管道：沙箱里子进程的 stdio pipe 会 EPERM。把 git 的 stdout 直接
  // 绑到一个普通文件描述符上（不是管道），再读文件。
  const dir = mkdtempSync(join(tmpdir(), 'dsh-privacy-'))
  const out = join(dir, 'files.z')
  const fd = openSync(out, 'w')
  let r
  try {
    r = spawnSync('git', ['-c', 'core.quotepath=false', 'ls-files', '-z'], {
      stdio: ['ignore', fd, 'ignore'],
    })
  } finally {
    closeSync(fd)
  }
  if (r.error || r.status !== 0) {
    console.error('[privacy] 无法读取 git 索引：' + (r.error ? r.error.message : 'git exit ' + r.status))
    console.error('[privacy] 隐私闸只对 git 跟踪文件生效；请在仓库根运行。')
    process.exit(2)
  }
  return readFileSync(out, 'utf8').split('\0').filter(Boolean)
}

function scan(file, text) {
  const hits = []
  const lines = text.split(/\r?\n/)
  for (const rule of RULES) {
    if (exempt(file, rule.id)) continue
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (rule.allowLine && rule.allowLine.test(line)) continue
      const m = rule.re.exec(line)
      if (!m) continue
      const raw = m[0]
      if (rule.allowMatch && rule.allowMatch.test(raw)) continue
      const shown = rule.mask ? redact(line, raw) : clip(line)
      hits.push({ rule: rule.id, level: rule.level, hint: rule.hint, line: i + 1, text: shown })
      break // 同一文件同一规则只报第一处，避免刷屏
    }
  }
  return hits
}

function redact(line, matched) {
  return clip(line.split(matched).join('[REDACTED]'))
}

function clip(s) {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > 180 ? one.slice(0, 177) + '...' : one
}

function shouldWarn(file) {
  if (WARN_QUIET_PREFIXES.some((p) => file.startsWith(p))) return false
  if (/(^|[\\/])(?:test|tests|bench|fixtures?)([\\/]|$)/.test(file)) return false
  return true
}

// 第三方目录里只认真正的凭据；上游作者的个人路径/邮箱不是本项目的隐私问题。
const VENDOR_HARD_RULES = new Set(['private-key', 'npm-token', 'github-token', 'aws-key', 'slack-token', 'sk-key'])

const files = trackedFiles()
const errors = []
const warnings = []
let scanned = 0
let skipped = 0

for (const file of files) {
  if (file === SELF) continue
  const ext = extname(file).toLowerCase()
  if (BINARY_EXT.has(ext)) { skipped++; continue }
  let size
  try { size = statSync(file).size } catch { skipped++; continue }
  if (!size || size > MAX_BYTES) { skipped++; continue }
  let text
  try { text = readFileSync(file, 'utf8') } catch { skipped++; continue }
  scanned++
  const vendor = VENDOR_PREFIXES.some((p) => file.startsWith(p))
  for (const hit of scan(file, text)) {
    if (vendor && !VENDOR_HARD_RULES.has(hit.rule)) continue
    if (hit.level === 'warn' && !shouldWarn(file)) continue
    const label = `${file}:${hit.line}  [${hit.rule}] ${hit.hint}`
    if (hit.level === 'error') errors.push(`${label}\n    ${hit.text}`)
    else warnings.push(`${label}\n    ${hit.text}`)
  }
}

console.log(`[privacy] 扫描 ${scanned} 个跟踪文件（跳过 ${skipped} 个二进制/超大文件）`)

if (warnings.length) {
  console.log(`\n[privacy] 警告 ${warnings.length} 条（不阻断；--all 时升级为失败）：`)
  for (const w of warnings.slice(0, 20)) console.log('  ! ' + w)
  if (warnings.length > 20) console.log(`  … 其余 ${warnings.length - 20} 条省略`)
}

if (errors.length) {
  console.error(`\n[privacy] 发现 ${errors.length} 处必须清除的私有信息：`)
  for (const e of errors) console.error('  x ' + e)
  console.error('\n[privacy] 处理建议：路径改用 process.env / os.homedir() / 相对路径；')
  console.error('[privacy] 邮箱与地址换成 example.com / 127.0.0.1；真凭据立刻轮换并改写历史。')
  process.exit(1)
}

if (STRICT && warnings.length) {
  console.error('\n[privacy] --all：警告级也判失败。')
  process.exit(1)
}

console.log('[privacy] OK：未发现本机路径、真实邮箱或凭据。')
