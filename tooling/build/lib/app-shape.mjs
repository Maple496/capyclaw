/**
 * App 形状读取器——闸（check-app-standard）与脚手架（app-scaffold）共用的唯一口径。
 * 全部是只读的文本识别：不加载任何套件模块、不启动宿主，结果确定。
 *
 *   suiteClaims(manifest, names)                 清单对「工具名 / 技能名 / 挂载路径」的占用（R6）
 *   readSurfaceEntry({ packageDir })            表面入口用的是哪种内核标准接口（R9）
 *   surfaceLiterals(text)                       workbench({ … }) 里的字面量（id / mountPath / domain / suite / controlMode）
 *   workbenchLiteralIssues(text, context)       R9 的字面量核对：domain / mountPath / controlMode（纯函数，可单测）
 *
 * 规范：docs/APP-STANDARD.md。
 *
 * controlMode 词表取自 @capyclaw/foundation/abi（经 tool-host 入口转出）：准入闸、描述符注册表、
 * workbench@1 适配器、桥模板共用一份，不得各写一套（2026-12-08 canvas/ppt 描述符整批被拒的根因）。
 */
import fs from 'node:fs'
import path from 'node:path'

import { CONTROL_MODES } from '@capyclaw/tool-host/src'

/**
 * 内核标准表面接口（@capyclaw/foundation/abi 导出的复合接口工厂）及其必需的内核端口。
 * app 表面只能二选一：嵌入宿主工作台（workbench@1）或自带独立服务（own-server@1）。
 */
export const SURFACE_ABIS = Object.freeze({
  workbench: Object.freeze({ factory: 'workbench(', port: 'os.workbench@', title: 'workbench@1（嵌入宿主工作台）' }),
  'own-server': Object.freeze({ factory: 'ownServer(', port: 'os.web@', title: 'own-server@1（自带独立服务）' }),
})

/**
 * 清单对工具名 / 技能名 / 挂载路径的占用。
 * @param {object} manifest 套件清单（dsh-suite.json 的内容）
 * @param {Iterable<string>} [names] 只统计这些包（默认全部；闸传 app 自有成员，避免把底座的 provides 算成冲突）
 */
export function suiteClaims(manifest, names = null) {
  const claims = { tools: [], skills: [], mountPaths: [] }
  if (!manifest || typeof manifest !== 'object') return claims
  const only = names ? new Set(names) : null
  for (const [name, entry] of Object.entries(manifest.packages || {})) {
    if (only && !only.has(name)) continue
    const provides = (entry && entry.provides) || {}
    for (const pattern of provides.tools || []) if (!claims.tools.includes(pattern)) claims.tools.push(pattern)
    for (const skill of provides.skills || []) if (!claims.skills.includes(skill)) claims.skills.push(skill)
  }
  for (const row of manifest.rows || []) {
    const mountPath = row && row.config && row.config.mountPath
    if (typeof mountPath === 'string' && !claims.mountPaths.includes(mountPath)) claims.mountPaths.push(mountPath)
  }
  return claims
}

/**
 * 读表面入口（表面包 package.json 的 main），识别它用的标准接口。
 * 只认三样硬证据：从 @capyclaw/foundation/abi 引入、出现哪个复合接口工厂、requires 里声明了哪些端口。
 */
export function readSurfaceEntry({ packageDir }) {
  const pkgFile = path.join(packageDir, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
  const main = typeof pkg.main === 'string' && pkg.main ? pkg.main : 'index.mjs'
  const file = path.join(packageDir, main)
  const text = fs.readFileSync(file, 'utf8')
  const requiresMatch = text.match(/requires:\s*\[([^\]]*)\]/)
  const requires = requiresMatch ? (requiresMatch[1].match(/'[^']*'|"[^"]*"/g) || []).map((s) => s.slice(1, -1)) : []
  return {
    pkgFile,
    file,
    text,
    requires,
    abis: Object.keys(SURFACE_ABIS).filter((name) => text.includes(SURFACE_ABIS[name].factory)),
    importsAbi: /from\s+['"]@capyclaw\/foundation\/abi['"]/.test(text),
    usesRaw: /\brawPlugin\s*\(/.test(text),
  }
}

/** workbench({ … }) 调用里的字面量；没写或不是字面量的键为 null。 */
export function surfaceLiterals(text) {
  const call = text.match(/\bworkbench\(\{([\s\S]*?)\}\)/)
  if (!call) return null
  const body = call[1]
  const pick = (key) => {
    const hit = body.match(new RegExp(`\\b${key}:\\s*(['"])([^'"]*)\\1`))
    return hit ? hit[2] : null
  }
  return { id: pick('id'), mountPath: pick('mountPath'), domain: pick('domain'), suite: pick('suite'), controlMode: pick('controlMode') }
}

/**
 * R9 的字面量核对（纯函数）：workbench({ … }) 里的 domain / mountPath / controlMode 必须是字面量，
 * 且与清单身份、词表一致。返回问题列表（空数组 = 通过），文案直接说该改成什么。
 *
 *   controlMode 必须显式写出（缺失即报）：适配器缺省按 'interface' 解析，但「写出来」才能让
 *   准入闸核对词表——2026-12-08 canvas/ppt 的入口被模板写成 controlMode:'canvas'/'ppt'，
 *   54 条能力描述符在宿主上被注册表拒收且只 warn。词表外一律报错。
 *
 * @param {string} text 表面入口源码
 * @param {{ appId: string, declaredMountPaths?: string[] }} context
 */
export function workbenchLiteralIssues(text, { appId, declaredMountPaths = [] } = {}) {
  const literals = surfaceLiterals(text)
  if (!literals) return []
  const issues = []
  if (literals.domain !== appId) {
    issues.push(`workbench( 的 domain 必须是字面量且等于 app id（路由表、模式锁、工具归属都按 domain == app id 对齐），实际：${literals.domain || '未写'}`)
  }
  const declared = declaredMountPaths.filter(Boolean)
  if (!literals.mountPath || !declared.includes(literals.mountPath)) {
    issues.push(`workbench( 的 mountPath 必须是字面量且等于清单 rows[0].config.mountPath（两处不一致 = 适配器与清单各挂一个路径），实际：${literals.mountPath || '未写'}，清单：${declared.join(', ') || '未写'}`)
  }
  if (!literals.controlMode) {
    issues.push(`workbench( 必须显式声明 controlMode: 'interface' 或 'browser'（能力描述符的控制面，词表只有这两个值；文档类工作台写 'interface'，浏览器工作台写 'browser'），实际：未写`)
  } else if (!CONTROL_MODES.includes(literals.controlMode)) {
    issues.push(`workbench( 的 controlMode 非法：'${literals.controlMode}'（只能是 ${CONTROL_MODES.join(' | ')}——描述符注册表拒收词表外的值，工具会整批静默注册不上；文档类工作台写 'interface'，浏览器工作台写 'browser'）`)
  }
  return issues
}
