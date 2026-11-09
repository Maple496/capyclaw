/**
 * ui-panel@1 适配器：把静态目录挂到共享宿主的挂载点。
 *
 * 文件读取、路径穿越防护、缓存头由 editor-host 负责；内核只负责解析目录与挂载。
 */
import { fileURLToPath } from 'node:url'

import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

export const kind = 'ui-panel@1'

export function createUiPanelAdapter({ host, net, log }) {
  return {
    kind,
    compile(impl, { spec, config, context }) {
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
      const editor = editorHost.createEditorHost({
        id: spec.name,
        dir,
        // shared-host 已剥离挂载前缀，子 app 中的路由使用相对根路径。
        basePath: '',
        index: impl.index,
      })

      const app = serviceHost.createApp({ id: spec.name, title: spec.name })
      for (const route of editor.routes()) app.use(route)

      let unmount
      try {
        unmount = net.mount(impl.mount, app)
      } catch (error) {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          `挂载面板 ${impl.mount} 失败：${error.message}`, { plugin: spec.name, prefix: impl.mount, cause: error })
      }

      log?.debug?.(`[foundation] ${spec.name} 面板挂到 ${impl.mount}`)
      return {
        app,
        editor,
        start: () => net.ready(),
        dispose: () => {
          if (typeof unmount === 'function') unmount()
        },
      }
    },
  }
}
