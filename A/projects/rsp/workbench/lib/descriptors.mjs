/**
 * RSP 能力描述符：契约真源在 contract/capabilities.json。
 * 登记进公共描述符面，供 conductor 等编排器发现（controlMode:'interface'）。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const contract = JSON.parse(readFileSync(path.join(HERE, '..', 'contract', 'capabilities.json'), 'utf8'))

export const RSP_CONTRACT_VERSION = contract.contractVersion
export const RSP_DESCRIPTORS = Object.freeze(contract.capabilities.map((d) => Object.freeze({ ...d })))

export function registerRspDescriptors(toolHost, { baseUrl = '', validate } = {}) {
  if (!toolHost?.registerCapabilityDescriptor) throw new Error('toolHost 缺少描述符面（需 @capyclaw/tool-host >= 0.2.0）')
  const registered = []
  for (const descriptor of RSP_DESCRIPTORS) {
    if (typeof validate === 'function') {
      const verdict = validate(descriptor)
      if (verdict && verdict.ok === false) {
        throw new Error(`rsp 描述符不合法 ${descriptor.name}: ${(verdict.errors || []).join('; ')}`)
      }
    }
    registered.push(toolHost.registerCapabilityDescriptor(descriptor, { baseUrl }))
  }
  return registered
}