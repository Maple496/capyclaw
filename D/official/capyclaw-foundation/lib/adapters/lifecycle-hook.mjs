/**
 * lifecycle-hook@1 的适配器。
 *
 * 运行时只执行 onStart / onStop。onInstall / onUpgrade 属于安装与升级流程：
 * 这里把它们登记进 hook 注册表（os.hooks），保证「声明了就找得到」。
 * 截至本版本仓内尚无自动 fire 它们的安装/升级消费者（见 plugin-abi.md §4.6）——
 * 这是已声明的集成点，不是已落地的自动钩子。安装器可经 os.hooks.run('install'|'upgrade', args)
 * 主动触发；run() 只提供调用 API，是否/何时调用由安装器决定。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

export const kind = 'lifecycle-hook@1'

export function createHookRegistry() {
  return {
    install: [],
    upgrade: [],
    register(phase, entry) {
      if (!this[phase]) throw new AbiError(ERROR_CODES.E_SCHEMA, `未知生命周期阶段 ${phase}`)
      this[phase].push(entry)
      return () => {
        const index = this[phase].indexOf(entry)
        if (index >= 0) this[phase].splice(index, 1)
      }
    },
    list() {
      return {
        install: this.install.map((entry) => entry.plugin),
        upgrade: this.upgrade.map((entry) => entry.plugin),
      }
    },
    /**
     * 安装/升级集成点：按登记顺序触发某阶段全部钩子，逐个 await。
     * 仓内暂无自动调用方（见头注）；这是给安装器（plugin-sync / plugin-drop / publisher）
     * 预留的调用 API。未知阶段抛稳定错误码 E_SCHEMA。
     */
    async run(phase, args = {}) {
      if (!this[phase]) throw new AbiError(ERROR_CODES.E_SCHEMA, `未知生命周期阶段 ${phase}`)
      const results = []
      for (const entry of [...this[phase]]) {
        results.push({ plugin: entry.plugin, result: await entry.run(args) })
      }
      return results
    },
  }
}

export function createLifecycleAdapter({ hooks, log }) {
  return {
    kind,
    compile(impl, { spec, config, context }) {
      const removers = []
      if (typeof impl.onInstall === 'function') {
        removers.push(hooks.register('install', { plugin: spec.name, run: impl.onInstall }))
      }
      if (typeof impl.onUpgrade === 'function') {
        removers.push(hooks.register('upgrade', { plugin: spec.name, run: impl.onUpgrade }))
      }
      let entered = false
      return {
        async start({ signal } = {}) {
          entered = true
          if (typeof impl.onStart === 'function') await impl.onStart({ plugin: spec.name, config, log, os: context?.os, signal })
        },
        dispose() {
          for (const remove of removers) remove()
          if (entered && typeof impl.onStop === 'function') return impl.onStop({ plugin: spec.name, config, log, os: context?.os })
        },
      }
    },
  }
}
