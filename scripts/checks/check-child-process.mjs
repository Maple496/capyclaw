#!/usr/bin/env node
/**
 * 进程闸：应用层不直接 fork 子进程。
 *
 * 规矩只有一条——**应用/套件不自己 spawn 进程**。进程启停是基建能力：
 *
 * - 长驻服务（workbench / MCP / 浏览器引擎…）交给 `service-broker`，它才是进程监管者；
 * - 一次性 CLI（himalaya、LibreOffice、curl、二维码工具…）走 foundation 的 `os.exec`
 *   端口（超时、采集输出、杀进程、截断一处管；唯一的实现是
 *   `layers/l0-foundation/capyclaw-foundation/lib/subsystems/exec.mjs`）。
 *
 * 本闸分两档：
 *
 *   - `ALLOWED`：基建自身的进程所有权（宿主壳、broker、profile 安装、桌面弹窗、
 *     RSP 被控端、`os.exec` 端口实现）。这些包**就是**进程边界的拥有者，必须豁免，理由要有；
 *   - `DEBT`：应用层还残留的直接 spawn。闸对它们只告警、不判红，但必须逐条登记迁移目标
 *     （`os.exec`），并在迁移完成后删除条目——残留同样告警。P2 迁移完成后此处为空。
 *
 * 判红条件：出现未登记的直接 spawn（新代码不许再开这个口子）；或 ALLOWED 里的
 * 文件已经不再 spawn（豁免表过期，等价于闸变松）。
 *
 * 只做静态扫描，不加载插件、不连 dsh。退出码 0 = 通过。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createVisibility } from '../lib/visibility.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const visibility = createVisibility(ROOT)

/* 「真的引了子进程模块」的三种写法。注释里提到 child_process 不算——
 * 正则要求它出现在 import/require/import() 的模块说明符位置上。 */
const PATTERNS = [
  { id: 'esm-import', re: /\bfrom\s*['"]node:child_process['"]/ },
  { id: 'esm-import-bare', re: /\bfrom\s*['"]child_process['"]/ },
  { id: 'require', re: /\brequire\s*\(\s*['"](?:node:)?child_process['"]\s*\)/ },
  { id: 'dynamic-import', re: /\bimport\s*\(\s*['"](?:node:)?child_process['"]\s*\)/ },
]

/* 基建自身的进程所有权。键是相对仓库根的 POSIX 路径，值是理由。 */
const ALLOWED = new Map([
  /* ── 端口实现：os.exec 是应用拿一次性子进程的唯一入口 ───────────── */
  ['layers/l0-foundation/capyclaw-foundation/lib/subsystems/exec.mjs',
    'os.exec 端口实现：一次性子进程的超时/输出采集/杀进程/截断唯一实现，应用不得绕过'],
  /* ── 宿主与基建：进程边界的所有者 ─────────────────────────────── */
  ['layers/l1-drivers/capyclaw-service-broker/lib/engine.mjs',
    '服务代理：长驻服务的启停与回收是它的职责，进程监管者必须能 spawn'],
  ['layers/l1-drivers/capyclaw-service-broker/lib/recovery.mjs',
    '服务代理的恢复路径：被监管服务崩溃/锁失效后强杀重生'],
  ['layers/l2-libraries/capyclaw-suite-kit/src/profile.mjs',
    'profile 安装与 doctor：调 pnpm install 与 dsh --dump-config，属于安装期工具而非应用运行期'],
  ['layers/l2-libraries/capyclaw-host-shell/src/auth-proxy.mjs',
    '宿主壳：认证代理拉起的 dsh web 子进程，是宿主生命周期的一部分'],
  ['layers/l2-libraries/capyclaw-host-shell/src/foreground-guard.mjs',
    '宿主壳：前台守卫查询/结束 dsh 进程，进程边界所有者'],
  ['layers/l2-libraries/capyclaw-host-shell/src/process-manager.mjs',
    '宿主壳：start/stop/restart 宿主进程的唯一实现'],
  ['layers/l2-libraries/capyclaw-host-shell/src/start-safe.mjs',
    '宿主壳：安全启动宿主（失败回退/端口占用重试）'],
  ['layers/l2-libraries/capyclaw-portal/lib/index.mjs',
    '基建能力：把服务页面弹到桌面（open/xdg-open/osascript 是唯一手段），不属于应用'],
  ['layers/l2-libraries/capyclaw-portal/lib/portal-darwin.mjs',
    'macOS 桌面弹窗后端：osascript 调系统 UI，平台的进程调用无法避免'],
  ['layers/l4-shell/capyclaw/index.js',
    'DSH 宿主侧的 capyclaw 插件：execFile 用于宿主进程隔离/残留清理，是宿主边界'],
  ['layers/l4-shell/capyclaw/lib/quarantine.mjs',
    '宿主插件的隔离回收：查出并结束被隔离的宿主进程'],
  /* ── 独立被控端：不在 DSH 宿主里跑 ─────────────────────────────── */
  ['layers/l3-suites/rsp-agent-win/lib/capture.mjs',
    'RSP/1 被控端独立进程：抓屏/编码依赖平台命令行工具，跑在被控设备上而非宿主内'],
  ['layers/l3-suites/rsp-agent-win/lib/hwprobe.mjs',
    'RSP/1 被控端独立进程：硬件与屏幕探测调平台命令'],
  ['layers/l3-suites/rsp-agent-win/lib/input.mjs',
    'RSP/1 被控端独立进程：输入注入调平台命令'],
  ['layers/l3-suites/rsp-agent-win/lib/pipeline-darwin.mjs',
    'RSP/1 被控端独立进程：macOS 抓屏管线调系统命令'],
  ['layers/l3-suites/rsp-agent-win/lib/pipeline.mjs',
    'RSP/1 被控端独立进程：抓屏管线调系统命令'],
  ['layers/l3-suites/rsp-agent-win/lib/wake.mjs',
    'RSP/1 被控端独立进程：唤醒显示器调平台命令'],
])

/* 应用层现存的直接 spawn：只告警，迁移到 `os.exec` 后删除条目。
 * 2026-12-02 P2 迁移完成（mail/browser/ppt 全部改走 os.exec），此处清空；
 * 新代码再直接 spawn 会直接判红（走下面的 errors 分支）。 */
const DEBT = new Map()

/* `build` 是构建脚本（esbuild/打包器本来就要 spawn），`artifacts` 是产物副本。 */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'artifacts', 'build', 'test', 'tests', 'coverage', 'bench', 'archive'])
const ROOTS = ['layers', 'archive/b-suites']

function rel(target) {
  return path.relative(ROOT, target).split(path.sep).join('/')
}

/** 从文件往上找最近的 package.json，找不到就退回目录路径。 */
function labelOf(file) {
  let dir = path.dirname(file)
  for (let i = 0; i < 8; i += 1) {
    const manifest = path.join(dir, 'package.json')
    if (fs.existsSync(manifest)) {
      try { return JSON.parse(fs.readFileSync(manifest, 'utf8')).name || rel(dir) } catch { return rel(dir) }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return rel(path.dirname(file))
}

/** 递归收集源码；深度要覆盖 server/、lib/、src/。 */
function collectSources(dir, depth = 0, out = []) {
  if (depth > 9) return out
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      const child = path.join(dir, entry.name)
      if (!visibility.isVisible(child)) continue
      collectSources(child, depth + 1, out)
    } else if (/\.(mjs|cjs|js|ts)$/.test(entry.name)) {
      out.push(path.join(dir, entry.name))
    }
  }
  return out
}

function main() {
  const { errors, warnings, scanned, exempted, debt } = scan()

  for (const warning of warnings) console.warn(`! ${warning}`)
  if (errors.length) {
    console.error(`进程闸失败（${errors.length}）：`)
    for (const error of errors) console.error(`- ${error}`)
    process.exitCode = 1
    return
  }
  const debtNote = debt ? `；应用层待迁移 ${debt} 处（改走 os.exec 后清零）` : '；应用层直接 spawn 已清零'
  console.log(`进程闸通过：扫了 ${scanned} 个源文件，未登记的直接 spawn 0 处，`
    + `进程边界豁免 ${exempted} 处${debtNote}`)
}

/**
 * 扫全仓，返回 { errors, warnings, scanned, exempted, debt }。
 * 测试直接调用它，不 spawn 子进程。
 */
export function scan() {
  const errors = []
  const warnings = []
  const usedAllowed = new Set()
  const usedDebt = new Set()
  let scanned = 0
  let exempted = 0

  for (const base of ROOTS) {
    const dir = path.join(ROOT, base)
    if (!fs.existsSync(dir)) continue
    for (const file of collectSources(dir)) {
      scanned += 1
      const text = fs.readFileSync(file, 'utf8')
      const hits = PATTERNS.filter(({ re }) => re.test(text)).map(({ id }) => id)
      if (!hits.length) continue
      const key = rel(file)
      if (ALLOWED.has(key)) {
        usedAllowed.add(key)
        exempted += 1
        continue
      }
      if (DEBT.has(key)) {
        usedDebt.add(key)
        warnings.push(`${labelOf(file)}: ${key} 直接 spawn 子进程（${hits.join(' / ')}）——${DEBT.get(key)}`)
        continue
      }
      errors.push(`${labelOf(file)}: ${key} 直接 spawn 子进程（${hits.join(' / ')}）——`
        + '应用层不经手进程：长驻服务请交给 service-broker，一次性命令请走 ctx.os.exec（端口），'
        + '确实属于进程边界时在 scripts/checks/check-child-process.mjs 的 ALLOWED 里登记理由')
    }
  }

  for (const key of ALLOWED.keys()) {
    if (!usedAllowed.has(key)) {
      errors.push(`豁免条目 ${key} 已经不再 spawn 子进程（或文件已删除）——请从 ALLOWED 清理`)
    }
  }
  for (const key of DEBT.keys()) {
    if (!usedDebt.has(key)) {
      warnings.push(`债务条目 ${key} 已经不再直接 spawn（迁移完成？）——请从 DEBT 清理`)
    }
  }

  return { errors, warnings, scanned, exempted, debt: usedDebt.size }
}

/** 判定一段源码会不会被进程闸命中。给测试用。 */
export function inspectSource(text) {
  return PATTERNS.filter(({ re }) => re.test(text)).map(({ id }) => id)
}

export const allowedEntries = () => new Map(ALLOWED)
export const debtEntries = () => new Map(DEBT)

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
