/**
 * @capyclaw/foundation 的 Cordis 入口：向同进程插件提供 ctx.os。
 *
 * 这是整个工程里唯一一处「把内核交给 dsh」的接缝。应用插件不 import 这个文件，
 * 它们只在自己的 apply 里拿到 ctx.os。
 */
import { createKernel } from './kernel.mjs'

export const name = 'capyclaw-foundation'

export function apply(ctx, config = {}) {
  const kernel = createKernel(ctx, config)
  const dispose = ctx.provide('os', kernel.os)
  console.log('[foundation] ready（abi v' + kernel.os.abi + '）')
  let cleanup
  return () => {
    if (cleanup) return cleanup
    // Withdraw the service immediately; retained references reject new mounts.
    cleanup = kernel.dispose()
    if (typeof dispose === 'function') dispose()
    return cleanup
  }
}
