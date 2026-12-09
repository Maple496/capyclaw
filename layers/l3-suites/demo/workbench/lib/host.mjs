/**
 * workbench@1 的 setup：内核适配器把窄宿主服务包与内核端口传进来，这里只拉起业务。
 *
 * 共用胶水（服务断言 / 前缀冲突 probe / listen rejection 兜底 / 台账 / 逆序释放）在
 * @capyclaw/suite-kit/host 的 setupSuiteWorkbenchHost；本文件只保留 app 自己的差异。
 */
import { setupSuiteWorkbenchHost } from '@capyclaw/suite-kit/host'
import { createDemoWorkbench } from './workbench.mjs'

export const name = 'demo-workbench'

/**
 * @param {{ host: object, os: object, log: object, config: object }} deps
 */
export async function setup({ host, os, log, config = {} }) {
  const handle = setupSuiteWorkbenchHost({ host, os, log }, config, {
    ns: name,
    suite: 'demo',
    mountPath: '/capyclaw/demo',
    title: '演示工作台',
    /* 会话写闸：非 read 工具执行前把调用者会话认领为 demo（plugin-kit 标准写闸，经 suite-kit
     * 在工具注册到 DSH 之前绑定）；没有 exec（MCP/HTTP 形态）不认领、不报错。 */
    bindSessionMode: true,
    createWorkbench: ({ toolHost, serviceHost, config: merged, mountPath }) => createDemoWorkbench({
      toolHost,
      serviceHost,
      config: { ...(merged || {}), mountPath },
    }),
  })
  if (handle.bail || !handle.workbench) {
    throw new Error('demo-workbench：前置条件不满足，工作台未挂载（详见 suite-kit 台账 warn）')
  }
  const workbench = handle.workbench

  return {
    registry: workbench.registry,
    url: workbench.app.url,
    editorUrl: workbench.app.url,
    mountPath: handle.mountPath,
    domain: 'demo',
    suite: 'demo',
    title: '演示工作台',
    controlMode: 'interface',
    dispose: () => handle.release(),
  }
}
