/**
 * @capyclaw/rsp-workbench 宿主入口：foundation ABI workbench@1 复合接口。
 *
 * 面装配（工具面 / 能力描述符 / __host__ 自检 / 表面握手 / 活动台账）由内核端口
 * `os.workbench` 统一完成（唯一实现在基石层的「工作台面」模块）；
 * 本插件只声明工作台身份与业务 setup。业务装配仍在 lib/host.mjs（可单测/standalone）。
 *
 * WebSocket 升级端点由业务 setup 内 app 路由提供，适配器不感知传输细节；
 * 描述符形状（contract/capabilities.json）经 setup 返回的 publishDescriptors 原样保留。
 */
import { createPlugin, workbench } from '@capyclaw/foundation/abi'
import { setup } from './lib/host.mjs'

export const { name, inject, apply } = createPlugin({
  name: 'rsp-workbench-host',
  /* 能力由 loader 在 mount 前校验（缺失 = E_CAP_MISSING，不静默降级）。 */
  requires: ['os.workbench@^1'],
  implements: [workbench({
    id: 'rsp-workbench',
    mountPath: '/capyclaw/rsp',
    title: 'RSP 远程屏幕工作台',
    suite: 'rsp',
    domain: 'rsp',
    controlMode: 'interface',
    setup,
  })],
}, import.meta.url)
