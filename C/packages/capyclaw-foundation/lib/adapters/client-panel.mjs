/**
 * client-panel@1 适配器：页面开机全局变量 + 可选静态面板。
 *
 * - bootGlobals 必须是同步函数；异步准备放在 prepare（start 阶段）里，
 *   结果通过 state 传给 bootGlobals，避免事件发射器无法 await 的竞态。
 * - 静态 root 与 ui-panel 共用 editorHost + serviceHost 共享前缀。
 */
import { fileURLToPath } from 'node:url'

import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

export const kind = 'client-panel@1'

export function createClientPanelAdapter({ host, net, log }) {
  return {
    kind,
    compile(impl, { spec, config, context }) {
      const ctx = context?.ctx
      if (typeof ctx?.on !== 'function') {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          'client-panel@1 需要支持 ctx.on 的 Cordis 宿主', { plugin: spec.name })
      }

      let unmount
      let editor
      let app
      if (impl.root) {
        const serviceHost = host.http()
        const editorHost = host.ui()
        if (!serviceHost?.createApp || !editorHost?.createEditorHost) {
          throw new AbiError(ERROR_CODES.E_CAP_MISSING,
            'ctx.editorHost / ctx.serviceHost 不可用：无法挂静态面板',
            { plugin: spec.name, capability: 'os.ui' })
        }
        if (!context?.baseUrl) {
          throw new AbiError(ERROR_CODES.E_BASE_URL_MISSING,
            `插件 ${spec.name} 缺少 baseUrl，无法解析 ${impl.root}`, { plugin: spec.name })
        }
        const dir = fileURLToPath(new URL(impl.root, context.baseUrl))
        editor = editorHost.createEditorHost({
          id: spec.name,
          dir,
          basePath: '',
          index: impl.index,
        })
        app = serviceHost.createApp({ id: spec.name, title: spec.name })
        try {
          for (const route of editor.routes()) app.use(route)
          unmount = net.mount(impl.mount, app)
        } catch (error) {
          /* 装配/挂载失败回收已建 app（editor 静态宿主无 close，GC 回收）。 */
          try { app.close?.() } catch { /* 尽力回收 */ }
          throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
            `挂载客户端面板 ${impl.mount} 失败：${error.message}`,
            { plugin: spec.name, prefix: impl.mount, cause: error })
        }
      }

      const panelState = { ready: typeof impl.prepare !== 'function', value: undefined }
      const off = ctx.on('webserver/index-inject', (table) => {
        if (!impl.bootGlobals || !panelState.ready || !Array.isArray(table)) return
        let globals
        try {
          globals = impl.bootGlobals({
            spec, config, log, os: context.os, state: panelState.value,
          })
        } catch (error) {
          log?.error?.(`[foundation] ${spec.name} bootGlobals 失败：${error.message}`)
          return
        }
        if (!globals || typeof globals !== 'object') return
        for (const [name, value] of Object.entries(globals)) {
          if (value !== undefined) table.push({ kind: 'global', name, value })
        }
      })

      return {
        editor,
        async start() {
          if (typeof impl.prepare === 'function') {
            panelState.value = await impl.prepare({
              spec, config, log, os: context.os,
            })
            panelState.ready = true
          }
          if (unmount) await net.ready()
        },
        dispose() {
          const errors = []
          try { if (typeof off === 'function') off() } catch (error) { errors.push(error) }
          try { if (typeof unmount === 'function') unmount() } catch (error) { errors.push(error) }
          try { app?.close?.() } catch (error) { errors.push(error) }
          if (errors.length) throw errors[0]
        },
      }
    },
  }
}
