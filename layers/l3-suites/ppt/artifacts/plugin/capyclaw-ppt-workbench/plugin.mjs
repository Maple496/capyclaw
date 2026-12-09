/**
 * foundation ABI workbench@1：工作台是标准接口，不是逃生舱。
 * 多面装配（工具/描述符/自检/表面/台账/释放）由内核适配器经 os.workbench 端口完成；
 * 本入口是唯一插件声明点：identity + setup，业务实现在 server/embedded-host.mjs。
 */
import { createPlugin, workbench } from '@capyclaw/foundation/abi'
import { activate } from './server/embedded-host.mjs'

export const { name, inject, apply } = createPlugin({
  name: 'ppt-workbench-host',
  requires: ['os.workbench@^1'],
  implements: [workbench({
    id: 'ppt-workbench',
    mountPath: '/capyclaw/ppt',
    domain: 'ppt',
    title: 'PPT 工作台运行时',
    suite: 'ppt',
    controlMode: 'interface',
    setup: activate,
  })],
}, import.meta.url)
