/**
 * 引导片段：内联进 cordis.patch.yml 的 mcp 行，只做一件事——
 * 在已安装的 profile 里找到「声明了本服务的那份套件清单」，然后 import 套件包里的
 * bridge/mcp-stdio-bridge.mjs。
 *
 * 为什么不让真正的代理源码内联进 patch：
 *   它是 19KB 左右的 JS，而 Windows 给整条命令行只有 32767 字符。写进 `node -e`
 *   参数里等于把余量一点点烧掉（当时已用到 57%），加一句注释都要提心吊胆。
 *   真正干活的文件放在套件包里（bridge/mcp-stdio-bridge.mjs），这里只留最短的
 *   寻址逻辑，安装路径在运行时解析。
 *
 * 契约（两种形态都支持）：
 *   node -e <本文件源码> <serviceId>
 *   node mcp-stdio-stub.mjs <serviceId>
 *
 * 寻址顺序：$DSH_SUITE_DIR → 扫 $DSH_HOME/profiles/<p>/node_modules/@capyclaw/<pkg>
 * 里 services.json 声明了该服务的那一份（套件产物与 broker 注册表两种形状都认）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const serviceId = process.argv
  .slice(1)
  .find((arg) => arg && !arg.startsWith('-') && !arg.endsWith('.mjs'))
if (!serviceId) {
  process.stderr.write('mcp-stdio-stub: 缺少 serviceId\n')
  process.exit(2)
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

/** 这个目录的 services.json 是否声明了本服务；是则返回 spec。 */
function declaredSpec(dir) {
  const manifest = readJson(path.join(dir, 'services.json'))
  /* services 既可能是数组（套件产物），也可能是 {id: spec} 映射（broker 注册表）。 */
  const list = Array.isArray(manifest?.services)
    ? manifest.services
    : Object.values(manifest?.services || {})
  const spec = list.find((item) => item && item.id === serviceId)
  return spec?.cmd?.length ? spec : null
}

function findSuiteDir() {
  const override = process.env.DSH_SUITE_DIR
  if (override && declaredSpec(override)) return override

  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const profilesRoot = path.join(home, 'profiles')
  let profiles = []
  try {
    profiles = fs.readdirSync(profilesRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch { /* 没有 profiles 目录 */ }

  for (const profile of profiles) {
    const modules = path.join(profilesRoot, profile.name, 'node_modules')
    let scopes = []
    try {
      scopes = fs.readdirSync(modules, { withFileTypes: true })
    } catch {
      continue
    }
    for (const scope of scopes) {
      const scopeDir = path.join(modules, scope.name)
      const dirs = []
      if (!scope.name.startsWith('@')) {
        dirs.push(scopeDir)
      } else {
        try {
          for (const pkg of fs.readdirSync(scopeDir, { withFileTypes: true })) dirs.push(path.join(scopeDir, pkg.name))
        } catch { /* 空 scope */ }
      }
      for (const dir of dirs) {
        if (declaredSpec(dir)) return dir
      }
    }
  }
  return null
}

const suiteDir = findSuiteDir()
if (!suiteDir) {
  process.stderr.write(`mcp-stdio-stub: 找不到声明了 ${serviceId} 的套件清单（$DSH_HOME/profiles/*/node_modules）\n`)
  process.exit(1)
}

const payload = path.join(suiteDir, 'bridge', 'mcp-stdio-bridge.mjs')
if (!fs.existsSync(payload)) {
  process.stderr.write(`mcp-stdio-stub: 套件包里缺少 ${path.relative(suiteDir, payload)}（${suiteDir}）\n`)
  process.exit(1)
}

/* 告诉代理清单位置，省掉它自己再扫一遍。 */
process.env.DSH_SUITE_DIR = suiteDir
await import(pathToFileURL(payload).href)
