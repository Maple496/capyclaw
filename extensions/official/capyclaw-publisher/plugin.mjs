/**
 * @capyclaw/publisher：foundation ABI 入口。
 *
 * 工具注册表仍在 server/tools.mjs；本文件只声明「我提供 publisher_* 工具」。
 * 工具名已经自带 publisher_ 前缀，所以关闭 namespace 前缀，避免双重前缀。
 */
import { createPlugin, toolProvider } from '@capyclaw/foundation/abi'
import { registry } from './server/tools.mjs'

export const { name, inject, apply } = createPlugin({
  name: 'publisher',
  requires: ['os.tools@^1'],
  implements: [toolProvider({
    namespace: 'publisher',
    prefixNamespace: false,
    instructions: [
      '先调用 publisher_capabilities 确认 contractVersion 为 1.x。',
      '先 publisher_whoami 确认 npm 凭据可用，再 publisher_preview 预演。',
      'publisher_execute 需要显式 confirm: true，发布不可撤销。',
    ].join('\n'),
    capabilities: { publisher: '1.0.0' },
    provide: () => registry,
  })],
}, import.meta.url)
