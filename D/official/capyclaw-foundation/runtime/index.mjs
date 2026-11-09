/**
 * 宿主运行时入口：给 dsh 之外的宿主装配插件用。
 *
 * 适用：独立技能服务、构建工具、e2e 夹具。
 * 不适用：应用插件。应用插件只允许 import `./abi` 与 `./kit`，
 * 由准入闸（scripts/checks/check-foundation-only.mjs）强制。
 *
 * 宿主的职责与 dsh 相同：提供 ctx 里真实存在的服务，内核据此探测能力表。
 */
export {
  createKernel,
  detectCapabilities,
  BASE_CAPABILITIES,
  KERNEL_VERSION,
  ABI_VERSION,
} from '../lib/kernel.mjs'
export { assertHostContract } from '../lib/host/contract.mjs'
export { createMemoryHost } from '../lib/host/memory.mjs'
export { createDshHost } from '../lib/host/dsh.mjs'
export * from '../abi/index.mjs'
