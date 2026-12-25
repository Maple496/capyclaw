/**
 * @capyclaw/app-store-workbench——宿主工作台表面入口（内核标准接口 workbench@1）。
 * 身份三处一致：domain == app id（app-store）、mountPath == 清单 rows[0].config.mountPath。
 */
import { createPlugin, workbench } from '@capyclaw/foundation/abi'
import { setup } from './lib/host.mjs'

export const { name, inject, apply } = createPlugin({
  name: 'app-store-workbench-host',
  requires: ['os.workbench@^1', 'os.exec@^1'],
  implements: [
    workbench({
      id: 'app-store-workbench',
      mountPath: '/capyclaw/store',
      domain: 'app-store',
      title: '应用商店',
      suite: 'app-store',
      controlMode: 'interface',
      setup,
    }),
  ],
}, import.meta.url)
