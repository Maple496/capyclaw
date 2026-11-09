/**
 * lifecycle-hook@1 的适配器。
 *
 * 运行时只执行 onStart / onStop；onInstall / onUpgrade 属于安装与升级流程，
 * 由安装器（publisher / dsh profile 安装）在对应时点读取描述符后调用。
 * 这里把它们登记进 hook 注册表，保证「声明了就找得到」。
 */
export const kind = 'lifecycle-hook@1'

export function createHookRegistry() {
  return {
    install: [],
    upgrade: [],
    register(phase, entry) {
      if (!this[phase]) throw new Error(`未知生命周期阶段 ${phase}`)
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
