/** Cordis 入口：向插件提供 ctx.workStore（通用作品持久化底座）。 */
import { defineDriver } from '@capyclaw/foundation/abi'
import { createWorkStore } from '../src/index.mjs'

const plugin = defineDriver({
  name: 'work-store',
  service: 'workStore',
  apply(ctx, config = {}) {
    const workStore = createWorkStore(config)
    const dispose = ctx.provide('workStore', workStore)
    return () => {
      try { workStore.close() } catch { /* 关闭失败不阻塞卸载 */ }
      dispose()
    }
  },
})

export const name = plugin.name
export const inject = plugin.inject
export const apply = plugin.apply
export default plugin
