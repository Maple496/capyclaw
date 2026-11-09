/**
 * dsh-tool-host 插件：向同进程插件提供 ctx.toolHost。
 */
import { defineDriver } from '@capyclaw/foundation/abi'
import { createToolHost } from '../src/index.mjs'

export const { name, inject, apply } = defineDriver({
  name: 'tool-host',
  service: 'toolHost',
  apply(ctx, config = {}) {
    const service = createToolHost(config)
    const dispose = ctx.provide('toolHost', service)
    console.log('[tool-host] ready')
    return () => { if (typeof dispose === 'function') dispose() }
  },
})
