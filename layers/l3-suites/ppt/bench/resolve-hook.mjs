/**
 * bench 专用模块解析钩子：让 bench 直接 import src 的业务代码，不起浏览器、不跑 artifacts 副本。
 *
 * src/server 有两类导入在源码树里不存在（构建期才拼出来）：
 *   1. `../infra/**`  —— kit 基建 shim（http/tuning 等），构建从 layers/l0-foundation/capyclaw-plugin-kit 拼。
 *      这里映射到 artifacts/plugin/capyclaw-ppt-workbench/server/infra/**（纯管道件，非 PPT 业务；
 *      业务代码一律走 src，优化前后 bench 量到的都是 src 的实现）。
 *   2. `../tools/**`  —— 构建把 src/mcp/tools 拷成 server/tools。这里直接映射回 src/mcp/tools。
 *
 * 只在目标文件确实不存在于 src 时才重定向，避免掩盖真实的源码文件。
 */
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC_SERVER = path.join(ROOT, 'src', 'server')
const SRC_TOOLS = path.join(ROOT, 'src', 'mcp', 'tools')
const ART_INFRA = path.join(ROOT, 'artifacts', 'plugin', 'capyclaw-ppt-workbench', 'server', 'infra')

export async function resolve(specifier, context, nextResolve) {
  if (context.parentURL && context.parentURL.startsWith('file:') && specifier.startsWith('.')) {
    const target = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier)
    const infraRoot = path.join(SRC_SERVER, 'infra') + path.sep
    const toolsRoot = path.join(SRC_SERVER, 'tools') + path.sep
    if (target.startsWith(infraRoot) && !fs.existsSync(target)) {
      const mapped = path.join(ART_INFRA, path.relative(infraRoot, target))
      if (fs.existsSync(mapped)) return { url: pathToFileURL(mapped).href, format: 'module', shortCircuit: true }
    }
    if (target.startsWith(toolsRoot) && !fs.existsSync(target)) {
      const mapped = path.join(SRC_TOOLS, path.relative(toolsRoot, target))
      if (fs.existsSync(mapped)) return { url: pathToFileURL(mapped).href, format: 'module', shortCircuit: true }
    }
  }
  return nextResolve(specifier, context)
}
