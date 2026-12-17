/**
 * workbench@1 的 setup：内核适配器把窄宿主服务包与内核端口传进来，这里只拉起业务。
 * 商店不认领会话模式（bindSessionMode:false）：安装/排序是跨领域管理动作，
 * 不应把调用者会话绑到 store 表面。
 */
import { setupSuiteWorkbenchHost } from '@capyclaw/suite-kit/host'
import { createStoreWorkbench } from './workbench.mjs'

export const name = 'app-store-workbench'

/**
 * @param {{ host: object, os: object, log: object, config: object }} deps
 */
export async function setup({ host, os, log, config = {} }) {
  const handle = setupSuiteWorkbenchHost({ host, os, log }, config, {
    ns: name,
    suite: 'app-store',
    mountPath: '/capyclaw/store',
    title: '应用商店',
    bindSessionMode: false,
    createWorkbench: ({ toolHost, serviceHost, config: merged, mountPath }) => createStoreWorkbench({
      toolHost,
      serviceHost,
      config: {
        ...(merged || {}),
        mountPath,
        /* profile scope 数据根：宿主 profileContext.dir 是真实 profile 目录
         *（服务器进程可能没有 DSH_PROFILE_DIR；实证 unkernel 数据在 profiles/<name>/plugin-data/）。 */
        profileDir: (merged || {}).profileDir || host?.profileContext?.dir || undefined,
      },
    }),
  })
  if (handle.bail || !handle.workbench) {
    throw new Error('app-store-workbench：前置条件不满足，工作台未挂载（详见 suite-kit 台账 warn）')
  }
  const workbench = handle.workbench

  return {
    registry: workbench.registry,
    url: workbench.app.url,
    editorUrl: workbench.app.url,
    mountPath: handle.mountPath,
    domain: 'app-store',
    suite: 'app-store',
    title: '应用商店',
    controlMode: 'interface',
    dispose: () => handle.release(),
  }
}
