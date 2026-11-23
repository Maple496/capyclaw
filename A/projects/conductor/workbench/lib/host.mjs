/**
 * conductor-workbench cordis 宿主入口：把可单测核心接进 DSH。
 * 公共胶水（safeGet/断言/缺服务降级/probe 兜底/__host__/portal/工具注册/描述符/逆序释放）
 * 收敛到 @capyclaw/suite-kit/host 的 mountSuiteWorkbench（P1-9）；本文件只保留 conductor 差异：
 * discoverCapabilities 描述符面闸（缺席未激活）、workStore 可选（plan 作品化，缺失纯内存）。
 */
import { mountSuiteWorkbench, resolveWorkStore } from '@capyclaw/suite-kit/host'
import { createConductorWorkbench } from './workbench.mjs'
import { CONDUCTOR_DESCRIPTORS } from './descriptors.mjs'

export const name = 'conductor-workbench'
export const inject = ['webServer']

export function apply(ctx, config = {}) {
  return mountSuiteWorkbench(ctx, config, {
    ns: name,
    suite: 'conductor',
    mountPath: '/capyclaw/conductor',
    title: 'Conductor 编排工作台',
    descriptors: CONDUCTOR_DESCRIPTORS,
    // prepare 已因缺 discoverCapabilities bail：走到发布时描述符面必然在场（无条件 publish）。
    descriptorsRequired: true,
    diagApplyExtra: (toolHost) => ` discover=${typeof toolHost?.discoverCapabilities}`,

    prepare: ({ toolHost, ctx, log, diag }) => {
      if (typeof toolHost.discoverCapabilities !== 'function') {
        diag('conductor BAIL: no discoverCapabilities')
        log.warn('toolHost 无描述符面（需 >=0.2.0）：conductor 无法发现能力，未激活')
        return false
      }
      // workStore 可选：优先 foundation os.works 能力面，回退裸服务；缺席降级纯内存。
      const workStore = resolveWorkStore(ctx)
      if (!workStore) log.warn('宿主没有 workStore：编排计划仅内存保存（不落作品库）')
      return { workStore }
    },

    createWorkbench: ({ toolHost, serviceHost, extra, config, mountPath }) => createConductorWorkbench({
      toolHost, serviceHost, workStore: extra.workStore,
      config: { mountPath, version: config.version || '0.1.0', authenticated: !!config.authenticated },
    }),

    hostInfo: (workbench, { workStore }) => ({ persisted: !!workStore }),
  })
}
