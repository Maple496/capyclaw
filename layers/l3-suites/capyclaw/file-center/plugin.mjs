/**
 * @capyclaw/capyclaw-file-center 宿主入口：标准接口组合（无 raw@1 逃生舱）。
 *
 * 一个入口声明三件事，三者共享 lib/host.mjs 的同一个 core（store/ingest/routes/tools）：
 *   - service-provider@1 —— provide `fileCenter` 服务给其它插件；
 *   - native-tools@1    —— file_* 工具注册进 DSH 原生工具面；
 *   - own-server@1      —— HTTP 面挂到 /capyclaw/files（嵌宿主网页端口，不另起端口）。
 *
 * 依赖宿主能力仅两个：os.web（网页端口）与 os.native-tools（原生工具面）；
 * 资产字节仓（os.assets）存在时字节交给它、中心只留索引，缺省时中心自持 blobs/。
 * 装配顺序由内核按 implements 顺序保证：service-provider 先建 core，另两个接口再取用。
 */
import { createPlugin, nativeTools, ownServer, serviceProvider } from '@capyclaw/foundation/abi'
import { BASE, SERVICE, createFileCenterHost } from './lib/host.mjs'

/* 三个接口共享的模块级装配结果；compile 顺序固定（service-provider 先）。 */
const shared = { core: null }

function core() {
  if (!shared.core) {
    throw new Error('file-center 尚未装配：service-provider@1 必须先于工具面/HTTP 面 compile')
  }
  return shared.core
}

const plugin = createPlugin({
  name: 'capyclaw-file-center',
  requires: ['os.web@^1.0.0', 'os.native-tools@^1.0.0'],
  provides: [`${SERVICE}@1.0.0`],
  implements: [
    serviceProvider({
      service: SERVICE,
      provide({ config, log, os }) {
        shared.core = createFileCenterHost({ config, log, os })
        return shared.core.service
      },
      start({ log, service }) {
        log?.info?.(`[file-center] 服务已就绪（根目录 ${service.root}，字节层 ${service.bytesBackend}）`)
      },
      stop() {
        try {
          shared.core?.dispose()
        } finally {
          shared.core = null
        }
      },
    }),
    nativeTools({
      provide: () => core().tools,
    }),
    ownServer({
      id: 'file-center',
      mounts: [{ path: BASE, handler: (req, res) => core().handle(req, res) }],
    }),
  ],
}, import.meta.url)

export const { name, inject, apply, spec } = plugin
