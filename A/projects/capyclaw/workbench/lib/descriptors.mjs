/**
 * capyclaw 能力描述符：契约真源在 contract/capabilities.json。
 * 注册进 tool-host 描述符注册表（公共层），供 conductor 这类平级编排器按类型发现。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const contract = JSON.parse(readFileSync(path.join(HERE, '..', 'contract', 'capabilities.json'), 'utf8'))

export const CAPYCLAW_CONTRACT_VERSION = contract.contractVersion
export const CAPYCLAW_DESCRIPTORS = Object.freeze(contract.capabilities.map((d) => Object.freeze({ ...d })))

/**
 * 把 capyclaw 描述符登记进 toolHost。baseUrl=本工作台调用入口（service-host app.url）。
 * @param {object} toolHost ctx.toolHost
 * @param {{ baseUrl?:string, validate?:Function }} options validate 通常注入 suite-kit validateCapabilityDescriptor
 */
export function registerCapyclawDescriptors(toolHost, { baseUrl = '', validate } = {}) {
  if (!toolHost?.registerCapabilityDescriptor) throw new Error('toolHost 缺少描述符面（需 @capyclaw/tool-host >= 0.2.0）')
  const registered = []
  for (const descriptor of CAPYCLAW_DESCRIPTORS) {
    if (typeof validate === 'function') {
      const verdict = validate(descriptor)
      if (verdict && verdict.ok === false) {
        throw new Error(`capyclaw 描述符不合法 ${descriptor.name}: ${(verdict.errors || []).join('; ')}`)
      }
    }
    registered.push(toolHost.registerCapabilityDescriptor(descriptor, { baseUrl }))
  }
  return registered
}
