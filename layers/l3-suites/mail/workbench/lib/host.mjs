/**
 * mail-workbench 宿主入口（workbench@1）：只装业务运行时。
 *
 * 共用胶水（服务断言 / 前缀冲突 probe / listen rejection 兜底 / 台账 / 逆序释放）
 * 在 `@capyclaw/suite-kit/host` 的 setupSuiteWorkbenchHost；工具面、描述符面、自检、
 * 表面握手、活动台账由内核 workbench@1 适配器经内核端口 os.workbench 统一装配。
 *
 * 本文件只保留 mail 差异：Himalaya 适配层、进程执行端口（os.exec）、文件中心（os.files、
 * 可选）、自定义描述符面（contract/capabilities.json 的既有形状）。
 */
import { setupSuiteWorkbenchHost } from '@capyclaw/suite-kit/host'
import { createMailWorkbench } from './workbench.mjs'
import { MAIL_DESCRIPTORS } from './descriptors.mjs'

export const name = 'mail-workbench'

/**
 * workbench@1 的 setup：适配器把窄宿主服务包与内核端口传进来，这里只拉起业务。
 * @param {{host:object, os:object, log:object, config:object}} deps
 */
export async function setup({ host, os, log, config = {} }) {
  const handle = setupSuiteWorkbenchHost({ host, os, log }, config, {
    ns: name,
    suite: 'mail',
    mountPath: '/capyclaw/mail',
    title: '邮件工作台',
    /* 会话写闸：非 read 工具执行前把调用者会话认领为 mail（plugin-kit 标准写闸，经 suite-kit
     * 在工具注册到 DSH 之前绑定）；没有 exec（MCP/HTTP 形态）不认领、不报错。 */
    bindSessionMode: true,
    createWorkbench: ({ toolHost, serviceHost, config: merged, mountPath }) => createMailWorkbench({
      toolHost,
      serviceHost,
      /* 进程执行端口（os.exec.spawn）：himalaya 是外部 CLI，套件不直连 node 子进程；
       * 端口缺席时 himalaya 会明确报错，而不是偷偷退回裸 spawn。 */
      spawn: os?.exec?.spawn,
      /* 文件中心可选：内核 os.files 现取（file-center 可能比 mail 晚激活，取不到就降级）。 */
      getFileCenter: () => os?.files ?? null,
      config: {
        ...merged,
        mountPath,
        /* 表面握手由内核适配器装配（os.workbench.attachSurfaceFace），业务不再自挂。 */
        version: merged.version || '0.1.0',
      },
    }),
  })
  if (handle.bail || !handle.workbench) {
    throw new Error('mail-workbench: 前置条件不满足，工作台未挂载（详见 suite-kit 台账 warn）')
  }
  const workbench = handle.workbench

  return {
    registry: workbench.registry,
    url: workbench.app.url,
    editorUrl: workbench.app.url,
    mountPath: handle.mountPath,
    domain: 'mail',
    suite: 'mail',
    title: '邮件工作台',
    controlMode: 'interface',
    /* 自定义描述符面：保留 contract/capabilities.json 的既有形状（字段与旧 raw 宿主一致），
     * names 交给适配器统一注销，面生命周期仍归内核。 */
    publishDescriptors({ baseUrl } = {}) {
      const registered = workbench.publishDescriptors(baseUrl, {})
      return { registered: registered.length, names: MAIL_DESCRIPTORS.map((d) => d.name) }
    },
    hostInfo: () => ({
      protocol: 'mail/1',
      binary: workbench.himalaya.binary,
      configPath: workbench.himalaya.configPath,
      hasConfig: Boolean(workbench.himalaya.configPath),
    }),
    dispose: () => handle.release(),
  }
}
