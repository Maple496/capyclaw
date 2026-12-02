/**
 * mail 工作台：foundation ABI workbench@1（复合接口），不再是 raw@1 逃生舱。
 *
 * 多面装配（工具面/描述符面/自检/表面握手/活动台账/释放）由内核适配器经
 * 内核端口 os.workbench 统一完成；本入口只声明工作台身份与业务 setup
 * （Himalaya 适配 + HTTP/MCP 业务面），实现在 lib/host.mjs。
 *
 * 为什么 mail 可以不用 raw：业务需要的宿主能力都有对应端口——
 *   webServer/systemPrompt/tools → host 窄包；外部 CLI → os.exec；
 *   共享文件 → os.files；描述符形状差异 → setup 返回 publishDescriptors。
 */
import { createPlugin, workbench } from '@capyclaw/foundation/abi'
import { setup } from './lib/host.mjs'

export const { name, inject, apply } = createPlugin({
  name: 'mail-workbench-host',
  requires: ['os.workbench@^1', 'os.exec@^1'],
  implements: [workbench({
    id: 'mail-workbench',
    mountPath: '/capyclaw/mail',
    domain: 'mail',
    title: '邮件工作台',
    suite: 'mail',
    controlMode: 'interface',
    setup,
  })],
}, import.meta.url)
