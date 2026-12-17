#!/usr/bin/env node
/**
 * 重复实现闸：同一个轮子只许有一份。
 *
 * 这一闸盯的是「功能级重复」——不是长得像，而是**同一个职责被两个包各写了一遍**。
 * 历史教训：MIME 表 8 份、escapeHtml 4 份、isLoopback 7 份、常量时间比较 4 份，
 * 每份的键集合和边界条件都略有不同，于是「同一个 .json 在 A 处带 charset、在 B 处不带」，
 * 「同源判定在网关放行 localhost、在 broker 不放行」。这类偏差单看任何一处都像对的。
 *
 * 规矩：下表每个职责都指定了**唯一正主**（`owner`）。别处出现同形定义即判红，
 * 除非在 `ALLOWED` 里登记了理由（独立发包、第三方快照、跨包不能互相依赖等）。
 * 正主文件本身必须真实存在并命中，否则同样判红——正主被删掉之后闸就空转了。
 *
 * 只匹配**定义**，不匹配使用：`const isLoopback = isLoopbackAddress` 这种别名
 * 是收口的正常产物，不该被误报。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createVisibility } from '../lib/visibility.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const visibility = createVisibility(ROOT)

const PLUGIN_KIT_HTTP = 'layers/l0-foundation/capyclaw-plugin-kit/src/util/http.mjs'
/* HTTP 服务的收口在 service/http（send/readBody/httpStatusFor），util/http 那套是 MIME/转义/回环。 */
const PLUGIN_KIT_SERVICE_HTTP = 'layers/l0-foundation/capyclaw-plugin-kit/src/service/http.mjs'

/* 每个职责一条：id、人话、定义形态、正主。 */
const RULES = [
  {
    id: 'mime-table',
    what: 'MIME 类型表',
    owner: PLUGIN_KIT_HTTP,
    re: /(?:\bMIME|\bMIME_TYPES|\bCONTENT_TYPES)\s*=\s*(?:\{|new Map\s*\(|Object\.freeze\s*\()/,
    hint: '改用 @capyclaw/plugin-kit/util/http 的 mimeFor()',
  },
  {
    id: 'escape-html',
    what: 'HTML 转义',
    owner: PLUGIN_KIT_HTTP,
    re: /(?:function\s+escapeHtml\b|(?:const|let|var)\s+escapeHtml\s*=)/,
    hint: '改用 @capyclaw/plugin-kit/util/http 的 escapeHtml()',
  },
  {
    id: 'timing-safe-equal',
    what: '常量时间字符串比较',
    owner: PLUGIN_KIT_HTTP,
    re: /import\s*\{[^}]*\btimingSafeEqual\b[^}]*\}\s*from\s*['"]node:crypto['"]/s,
    hint: '改用 @capyclaw/plugin-kit/util/http 的 timingSafeEqualText(actual, expected)',
  },
  {
    id: 'loopback-check',
    what: '回环地址/同源判定',
    owner: PLUGIN_KIT_HTTP,
    re: /function\s+isLoopback\w*\s*\(/,
    hint: '改用 @capyclaw/plugin-kit/util/http 的 isLoopbackAddress / isLoopbackRequest / isLoopbackOrigin',
  },
  {
    id: 'service-resolve',
    what: '宿主服务解析（裸摸反射读取 / 自写跨隔离查找 / 自写同名解析器）',
    owner: 'layers/l0-foundation/capyclaw-foundation/lib/ctx-service.mjs',
    /* 三种形态都要认：
     *   ① 裸摸反射读取（历史上三份实现都是这一行）；
     *   ② 自写跨隔离查找（扫 root.store 那种）；
     *   ③ 声明一个叫 getService 的本地实现——它多半就是第 4 份副本，
     *      哪怕写法完全不同也要拦住（file-center / gateway 都这样躲过旧规则）。
     * 只认「声明」不认「引用」：import 与薄委托都是收口后的正常写法，不该报。
     * 注意本文件自己的注释也会被扫到，所以这段说明里不写代码形状。 */
    re: /\.reflect\??\.get\b|findServiceByStore\s*\(|(?:function|const|let|var)\s+getService\s*[=(]/,
    hint: '改用 @capyclaw/foundation/service 的 getService(ctx, name)'
      + '（唯一解析：ctx.get → reflect.get → store 扫描；缺席返回 undefined，绝不抛）',
  },
  {
    id: 'http-status-map',
    what: '错误码 → HTTP 状态码映射',
    owner: PLUGIN_KIT_SERVICE_HTTP,
    /* 三种形态都认：自写 statusFor 函数、自写 statusForError 一类变体、
     * 以及直接摊在文件里的「码 → 数字」映射常量。
     * 只认「声明」不认「引用」：import 与调用 httpStatusFor(...) 都是收口后的写法。 */
    re: /function\s+(?:http)?[Ss]tatusFor\w*\s*\(|(?:const|let|var)\s+(?:HTTP_STATUS\w*|STATUS_BY_CODE|STATUS_MAP|HTTP_CODE_MAP)\s*=\s*(?:\{|new Map)/,
    hint: '改用 @capyclaw/plugin-kit/service/http 的 httpStatusFor(code, domainCodes, fallback)'
      + '（通用码在共享表里，各套件只传自己的领域码与兜底值）',
  },
  {
    id: 'embed-client',
    what: '浏览器侧嵌入握手客户端（window.CapyclawEmbed）',
    owner: 'layers/l0-foundation/capyclaw-foundation/client/embed.js',
    /* 浏览器侧无构建、无依赖的握手脚本。历史教训（2026-12-02）：suite-kit 曾与内核
     * 各存一份字节相同的副本，两处都能被 `<script src>` 引入，于是「哪份在跑」取决于
     * 套件从哪个包取文件——典型的第二份真源。现在只由内核提供，surface 端点分发。 */
    re: /(?:window|globalThis)\.CapyclawEmbed\s*=/,
    hint: '由内核 client/embed.js 经 surface 的 /embed.js 端点分发；不要在套件里再复制一份',
  },
  {
    id: 'ref-to-path',
    what: '文件引用 → 本机路径的适配器（调物化 API 换路径）',
    owner: 'layers/l0-foundation/capyclaw-foundation/lib/files.mjs',
    /* 判别特征取「调物化 API」而不是「认 @file 前缀」：前缀识别可能写成正则、slice 或常量比较，
     * 形状太多认不全；而真正把引用换成路径绕不开一次物化调用——这是该职责的唯一出口。
     * 提供方（file-center 的存储与工具面）天然要调它自己的 store，在 ALLOWED 里登记。
     * 注释里不写调用形状，本文件自己也会被扫。 */
    re: /\.materialize\s*\(/,
    hint: '改用 @capyclaw/foundation/files 的 materializeRef / materializeRefs'
      + '（唯一适配器：前缀识别、物化调用、缺席判定都在那里；各套件只翻译错误码）',
  },
]

/* 允许在别处出现的同形定义。键是相对仓库根的 POSIX 路径，值是理由。 */
const ALLOWED = new Map([
  ['layers/l4-shell/capyclaw-file-center/lib/host.mjs',
    'file-center 是物化能力的提供方：这里把 store 的物化暴露成 os.files 服务，'
    + '是「唯一适配器」的下游实现，不是消费者侧的第四份副本'],
  ['layers/l4-shell/capyclaw-file-center/src/tools.mjs',
    'file-center 自己的 file_path 工具：它的职责就是把引用物化成路径并回给调用方，'
    + '属于提供方工具面，不经过基石层适配器（否则适配器调用自己）'],
  /* 浏览器半是跨边界例外：DSH 客户端的单文件 bundle 包在 window.__ModuleLoader__ 里，
   * require 只提供 react/react-dom，无法 import 宿主侧 @capyclaw/foundation/service。
   * 页面侧读宿主服务（含跨隔离分支）只能走 Cordis 反射，这是唯一可用形态，
   * 不是「第四份宿主实现」；新客户端请复用这一段形状，不要再发明新写法。 */
  ['layers/l4-shell/capyclaw-chat-slot/client/client.js',
    '浏览器半：页面侧单文件客户端，经 Cordis 反射取宿主服务，无法 import 宿主 Node 模块'],
  ['layers/l4-shell/capyclaw-plugin-drop/client.js',
    '浏览器半：页面侧单文件客户端，经 Cordis 反射取宿主服务，无法 import 宿主 Node 模块'],
  ['layers/l4-shell/capyclaw-portal-hud/client/client.js',
    '浏览器半：页面侧单文件客户端，经 Cordis 反射取宿主服务，无法 import 宿主 Node 模块'],
  ['layers/l4-shell/capyclaw-session-keeper/client/client.js',
    '浏览器半：页面侧单文件客户端，经 Cordis 反射取宿主服务，无法 import 宿主 Node 模块'],
  ['layers/l4-shell/capyclaw-session-tabs/client/client.js',
    '浏览器半：页面侧单文件客户端，经 Cordis 反射取宿主服务，无法 import 宿主 Node 模块'],
  ])

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'artifacts', 'test', 'coverage',
  'vendor', 'fixtures', 'examples', 'archive',
])
/* tooling/build 是产物生成器：桥接套件的宿主模板写在这里，漏扫它等于四个套件的宿主无人看守。 */
const ROOTS = ['layers', 'tooling/tools', 'tooling/build', 'scripts']

function rel(target) {
  return path.relative(ROOT, target).split(path.sep).join('/')
}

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

/**
 * 已发布套件的源码必须能被本闸扫到。
 *
 * 历史教训（2026-11-27）：`layers/l3-suites/unkernel/` 整目录未被 git 跟踪，而 visibility 的语义是
 * 「跟踪 = 属于本仓」，于是本闸对这一棵树**整棵跳过**——契约看起来全绿，实际那个套件的宿主
 * 里还躺着一份裸 reflect 解析，直到 Linux 沙箱收 @file 引用失败才暴露。闸不该有盲区：
 * 产物里列出的成员，其源目录若扫不到，必须点名。
 */
function artifactSourceGaps() {
  const gaps = []
  const byName = new Map()
  for (const base of ['layers']) {
    const dir = path.join(ROOT, base)
    if (!fs.existsSync(dir)) continue
    for (const pkgFile of findPackages(dir)) {
      let name
      try { name = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).name } catch { continue }
      if (name && !byName.has(name)) byName.set(name, path.dirname(pkgFile))
    }
  }

  /* 框架产物：唯一发布包的依赖闭包必须都能在本仓 layers 找到源目录并被 git 跟踪。
   * 旧 artifacts/suites 已随套件迁出；存在时保留同一检查，避免外部仓误用。 */
  const frameworkManifest = path.join(ROOT, 'artifacts/framework/package/assemble.json')
  if (fs.existsSync(frameworkManifest)) {
    let meta = null
    try { meta = JSON.parse(fs.readFileSync(frameworkManifest, 'utf8')) } catch { /* 下面按缺失报 */ }
    if (!meta) {
      gaps.push('artifacts/framework/package/assemble.json 损坏：无法核对框架产物的依赖闭包源码')
    } else {
      const closure = [...new Set([...(meta.members || []), ...(meta.dependencies || [])])]
      for (const member of closure) {
        const dir = byName.get(member)
        if (!dir) {
          gaps.push(`框架产物成员 ${member} 在 layers 下找不到源目录——产物里的代码没有任何闸在看守它`)
        } else if (!visibility.isVisible(dir)) {
          gaps.push(`${rel(dir)} 未被 git 跟踪，但它是框架产物 ${member} 的源目录：本闸会整棵跳过`)
        }
      }
    }
  } else {
    gaps.push('未找到框架拼装产物 artifacts/framework/package/assemble.json —— 先运行 npm run assemble:framework')
  }

  const suitesDir = path.join(ROOT, 'artifacts/suites')
  let entries = []
  try { entries = fs.readdirSync(suitesDir, { withFileTypes: true }) } catch { return gaps }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const manifest = path.join(suitesDir, entry.name, 'package', 'assemble.json')
    if (!fs.existsSync(manifest)) continue
    let meta
    try { meta = JSON.parse(fs.readFileSync(manifest, 'utf8')) } catch { continue }
    /* 桥接套件（browser/ppt/canvas）的成员源码由 tooling/build/bridge-build.mjs 生成在
     * layers/l3-suites/<id>/artifacts/ 下，本来就不在源目录里——「找不到源目录」对它们是正常状态，
     * 不点名；桥接宿主模板由 ALLOWED 里那条豁免单独盯。 */
    const bridged = BRIDGE_SUITES.has(eventName(meta))
    for (const member of meta.members || []) {
      const dir = byName.get(member)
      if (!dir) {
        if (!bridged) {
          gaps.push(`套件 ${entry.name} 的成员 ${member} 在 layers/l3-suites、layers/l4-shell、layers 下找不到源目录`
            + '——产物里的代码没有任何闸在看守它')
        }
        continue
      }
      if (!visibility.isVisible(dir)) {
        gaps.push(`${rel(dir)} 未被 git 跟踪，但它是已发布套件 ${entry.name} 的成员源码：`
          + '本闸会整棵跳过，契约看起来全绿实则无人检查'
          + '（`git add` 该目录；若它不该发布，就从套件成员里移除并按 assemble 重装）')
      }
    }
  }
  return gaps
}

/** assemble.json 的套件身份：优先取 bridge 字段，其次取目录名。 */
function eventName(meta) {
  return String(meta.bridge || meta.suite || '').replace(/^@capyclaw\//, '').replace(/-suite$/, '')
}

const BRIDGE_SUITES = new Set(['browser', 'ppt', 'canvas'])

/** 找某个目录下所有 package.json（限深度，跳过 node_modules 等）。 */
function findPackages(dir, depth = 0, out = []) {
  if (depth > 5) return out
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      findPackages(path.join(dir, entry.name), depth + 1, out)
    } else if (entry.name === 'package.json') {
      out.push(path.join(dir, entry.name))
    }
  }
  return out
}

/** 扫全仓，返回 { errors, scanned, duplicates, exempted }。测试直接调用，不 spawn。 */
export function scan() {
  const errors = []
  const scanned = []
  const used = new Set()
  let duplicates = 0
  let exempted = 0

  const ownersSeen = new Set()
  const hitsByRule = new Map(RULES.map((rule) => [rule.id, []]))

  for (const base of ROOTS) {
    const dir = path.join(ROOT, base)
    if (!fs.existsSync(dir)) continue
    for (const file of collectSources(dir)) {
      scanned.push(rel(file))
      const text = fs.readFileSync(file, 'utf8')
      for (const rule of RULES) {
        if (!rule.re.test(text)) continue
        const key = rel(file)
        if (key === rule.owner) { ownersSeen.add(rule.id); continue }
        if (ALLOWED.has(key)) { used.add(key); exempted += 1; continue }
        duplicates += 1
        hitsByRule.get(rule.id).push(key)
        errors.push(`${key} 又写了一份${rule.what}——${rule.hint}`
          + `（唯一正主是 ${rule.owner}；确实不能共用时，`
          + '在 scripts/checks/check-duplicate-helpers.mjs 的 ALLOWED 里登记理由）')
      }
    }
  }

  for (const rule of RULES) {
    if (!ownersSeen.has(rule.id)) {
      errors.push(`正主 ${rule.owner} 里找不到${rule.what}了——规矩失效，请同步更新 RULES`)
    }
  }
  for (const key of ALLOWED.keys()) {
    if (!used.has(key)) errors.push(`豁免条目 ${key} 已经没有重复定义了——请从 ALLOWED 清理`)
  }

  errors.push(...artifactSourceGaps())

  return { errors, scanned: scanned.length, duplicates, exempted, hitsByRule }
}

/** 给测试用：判断一段源码里出现了哪些被盯的职责。 */
export function inspectSource(text) {
  return RULES.filter((rule) => rule.re.test(text)).map((rule) => rule.id)
}

export const owners = () => Object.fromEntries(RULES.map((rule) => [rule.id, rule.owner]))
export const allowedEntries = () => new Map(ALLOWED)

function main() {
  const { errors, scanned, exempted } = scan()
  if (errors.length) {
    console.error(`重复实现闸失败（${errors.length}）：`)
    for (const error of errors) console.error(`- ${error}`)
    process.exitCode = 1
    return
  }
  console.log(`重复实现闸通过：扫了 ${scanned} 个源文件，`
    + `${RULES.length} 类职责各只有一份实现，登记豁免 ${exempted} 处`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
