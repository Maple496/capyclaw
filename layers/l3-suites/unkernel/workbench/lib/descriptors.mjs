/**
 * 能力描述符：contract/capabilities.json 是唯一真源，代码只做加载/校验/注册。
 * 与 mail 套件同构（layers/l3-suites/mail/workbench/lib/descriptors.mjs）。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const contract = JSON.parse(readFileSync(path.join(HERE, '..', 'contract', 'capabilities.json'), 'utf8'))

export const LINUX_CONTRACT_VERSION = contract.contractVersion
export const LINUX_DESCRIPTORS = Object.freeze(contract.capabilities.map((descriptor) => Object.freeze({ ...descriptor })))
export const LINUX_SURFACE = contract.surface

export function registerLinuxDescriptors(toolHost, { baseUrl = '', validate } = {}) {
  if (!toolHost || typeof toolHost.registerCapabilityDescriptor !== 'function') {
    throw new Error('toolHost.registerCapabilityDescriptor 不可用：无法发布 Linux 沙箱能力描述符')
  }
  const registered = []
  for (const descriptor of LINUX_DESCRIPTORS) {
    if (typeof validate === 'function') {
      const verdict = validate(descriptor)
      if (verdict && verdict.ok === false) {
        throw new Error(`能力描述符非法（${descriptor?.name}）：${(verdict.errors || []).join('; ')}`)
      }
    }
    toolHost.registerCapabilityDescriptor(descriptor, { baseUrl })
    registered.push(descriptor.name)
  }
  return registered
}