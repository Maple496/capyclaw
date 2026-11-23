/**
 * rsp-workbench cordis 宿主入口：把可单测核心接进 DSH。
 * 公共胶水（safeGet/断言/缺服务降级/probe 兜底/__host__/portal/工具注册/描述符/逆序释放）
 * 收敛到 @capyclaw/suite-kit/host 的 mountSuiteWorkbench（P1-9）；本文件只保留 rsp 差异：
 * manager.close disposer、会话模式守卫 bindToolsToSessionMode、常驻连接 startPersistent、
 * __host__.protocol/status 字段。路由冲突只警告退出本条目，绝不升级为宿主崩溃。
 */
import os from 'node:os'
import path from 'node:path'
import { mountSuiteWorkbench, resolveWorkStore } from '@capyclaw/suite-kit/host'
import { createRspWorkbench } from './workbench.mjs'
import { RSP_DESCRIPTORS } from './descriptors.mjs'
import { bindToolsToSessionMode } from './session-mode.mjs'

export const name = 'rsp-workbench'
export const inject = ['webServer']

export function apply(ctx, config = {}) {
  const hostDir = config.hostDir || path.join(os.homedir(), '.dsh-rsp')
  return mountSuiteWorkbench(ctx, config, {
    ns: name,
    suite: 'rsp',
    mountPath: '/capyclaw/rsp',
    title: 'RSP 远程屏幕工作台',
    descriptors: RSP_DESCRIPTORS,
    // 原实现无条件 publish（不探测 registerCapabilityDescriptor），保持等价。
    descriptorsRequired: true,

    createWorkbench: ({ toolHost, serviceHost, config, mountPath }) => createRspWorkbench({
      toolHost, serviceHost,
      config: { mountPath, version: config.version || '0.1.0', hostDir },
    }),

    afterListen: ({ ctx, workbench, push }) => {
      push(() => { workbench.manager.close().catch(() => {}) })
      // 会话模式守卫：非 read 工具执行前把「调用者会话」钉到 rsp 工作台
      // （与 ppt/browser/canvas 同语义）。认领成功后 portal-hud 会把查看器摆到主区，
      // 于是 AI 一动手，人在主区就能看到实时画面并随时介入。
      // workStore 可选：优先 foundation os.works 能力面，回退裸服务；缺席跳过守卫。
      bindToolsToSessionMode(workbench.registry, { getWorkStore: () => resolveWorkStore(ctx) })
    },

    afterTools: ({ workbench, log }) => {
      // 持久化连接态：激活即连记住的 active 目标（进程级常驻、跨会话共享、掉线退避重试）。
      // 新会话/宿主重启后 rsp_status 与主区查看器缺省即「已连接」，无需每次 rsp_connect。
      try { workbench.manager.startPersistent() } catch (e) { log.warn('rsp-workbench: 常驻连接启动失败:', e?.message || e) }
    },

    hostInfo: (workbench) => ({ protocol: 'rsp/1', status: workbench.manager.status() }),
  })
}
