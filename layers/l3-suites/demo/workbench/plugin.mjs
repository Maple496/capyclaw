/**
 * @capyclaw/demo-workbench——宿主工作台表面入口（内核标准接口 workbench@1）。
 *
 * 这里只声明「我是什么、要哪个内核端口、装配谁」。工具面、描述符面、自检、表面握手
 * （embed.js / visibility.js）、活动台账都由内核适配器经端口 os.workbench 统一装配，
 * 本包不直连 ctx。身份三处一致：domain == app id、mountPath == 清单 rows[0].config.mountPath。
 */
import { createPlugin, workbench } from '@capyclaw/foundation/abi'
import { setup } from './lib/host.mjs'

export const { name, inject, apply } = createPlugin({
  name: 'demo-workbench-host',
  requires: ['os.workbench@^1'],
  implements: [
    workbench({
      id: 'demo-workbench',
      mountPath: '/capyclaw/demo',
      domain: 'demo',
      title: '演示工作台',
      suite: 'demo',
      controlMode: 'interface',
      setup,
    }),
  ],
}, import.meta.url)
