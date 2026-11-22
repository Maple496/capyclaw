/** @capyclaw/asset-service 插件：向同进程插件提供 ctx.assets。 */
import { defineDriver } from '@capyclaw/foundation/abi'
import { createAssetHost } from '../src/index.mjs'

export const { name, inject, apply } = defineDriver({
  name: 'asset-service',
  service: 'assets',
  apply(ctx, config = {}) {
    const service = createAssetHost(config)
    const dispose = ctx.provide('assets', service)
    console.log('[asset-service] ready')
    return () => { if (typeof dispose === 'function') dispose() }
  },
})
