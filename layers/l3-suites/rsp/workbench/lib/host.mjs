/**
 * rsp-workbench 业务 setup：把可单测核心接进 DSH。
 * 面装配（工具/描述符/自检/表面/台账）由 foundation 的 workbench@1 适配器统一完成；
 * 公共宿主胶水（服务断言/前缀 probe/监听兜底/释放栈）收敛到
 * @capyclaw/suite-kit/host 的 setupSuiteWorkbenchHost。本文件只保留 rsp 差异：
 * hostDir 默认值、会话写闸（spec.bindSessionMode：suite-kit 在工具注册到 DSH 之前
 * 接上 plugin-kit 的标准写闸，kind=rsp、claimedBy=rsp-workbench）、常驻连接 startPersistent、
 * __host__.protocol/status 字段、manager.close 释放。路由冲突只警告退出本条目，
 * 绝不升级为宿主崩溃。
 */
import os from 'node:os'
import path from 'node:path'
import { setupSuiteWorkbenchHost } from '@capyclaw/suite-kit/host'
import { createRspWorkbench } from './workbench.mjs'
import { RSP_DESCRIPTORS } from './descriptors.mjs'

export const name = 'rsp-workbench'

/**
 * workbench@1 setup 契约：返回 { registry, url, editorUrl, mountPath, publishDescriptors,
 * afterFaces, hostInfo, dispose }。这里的 `os` 是内核端口（os.workbench / os.exec / os.files…），
 * 不是节点 os 模块。
 */
export async function setup({ host, os: osPort, log, config = {} } = {}) {
  const hostDir = config.hostDir || path.join(os.homedir(), '.dsh-rsp')
  const handle = setupSuiteWorkbenchHost({ host, os: osPort, log }, config, {
    ns: name,
    suite: 'rsp',
    mountPath: '/capyclaw/rsp',
    title: 'RSP 远程屏幕工作台',
    /* 会话写闸：非 read 工具执行前把「调用者会话」钉到 rsp 工作台（与 ppt/browser/canvas 同语义）。
     * 认领成功后 portal-hud 会把查看器摆到主区，于是 AI 一动手，人在主区就能看到实时画面并随时介入。
     * 必须在这里（setup 内、工具注册到 DSH 之前）绑：tool-host 的 registerWithDsh 在注册那一刻
     * 捕获实现，afterFaces 再包对原生工具面无效。 */
    bindSessionMode: true,
    createWorkbench: ({ toolHost, serviceHost, config: merged, mountPath }) => createRspWorkbench({
      toolHost,
      serviceHost,
      /* 表面握手由适配器挂载，避免同路径重复注册。 */
      config: { mountPath, version: merged.version || '0.1.0', hostDir },
    }),
  })
  if (handle.bail || !handle.workbench) {
    throw new Error('rsp-workbench: 前置条件不满足，工作台未挂载（详见 suite-kit 台账 warn）')
  }

  const workbench = handle.workbench
  const mountPath = handle.mountPath
  return {
    registry: workbench.registry,
    url: workbench.app.url,
    editorUrl: workbench.app.url,
    mountPath,
    domain: 'rsp',
    suite: 'rsp',
    title: 'RSP 远程屏幕工作台',
    controlMode: 'interface',
    /* 描述符面保持 contract/capabilities.json 原形状（不改成按工具逐个注册的通用形状），
     * 避免改变 conductor 的发现语义；names 交给适配器统一注销。 */
    publishDescriptors({ baseUrl } = {}) {
      const registered = workbench.publishDescriptors(baseUrl, {})
      return { registered: registered.length, names: RSP_DESCRIPTORS.map((descriptor) => descriptor.name) }
    },
    /* 工具面就位后：常驻连接（旧 afterTools 语义）。会话写闸已在 setup 内经 suite-kit
     * 的 bindSessionMode 钩子绑定，不在这里补——那时原生工具面已捕获未包的实现。 */
    afterFaces() {
      handle.push(() => { workbench.manager.close().catch(() => {}) })
      // 持久化连接态：激活即连记住的 active 目标（进程级常驻、跨会话共享、掉线退避重试）。
      // 新会话/宿主重启后 rsp_status 与主区查看器缺省即「已连接」，无需每次 rsp_connect。
      try { workbench.manager.startPersistent() } catch (error) {
        log?.warn?.('rsp-workbench: 常驻连接启动失败:', error?.message || error)
      }
    },
    hostInfo: () => ({ protocol: 'rsp/1', status: workbench.manager.status() }),
    dispose: () => handle.release(),
  }
}
