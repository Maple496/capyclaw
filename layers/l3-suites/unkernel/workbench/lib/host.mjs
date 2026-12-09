/**
 * unkernel-workbench 业务 setup：Linux 沙箱工作台（workbench@1）。
 *
 * 面装配（工具面 / 能力描述符 / __host__ 自检 / 表面握手 / 活动台账）由 foundation 的
 * workbench@1 适配器统一完成；公共宿主胶水（服务断言 / 前缀 probe / 监听兜底 / 释放栈）
 * 收敛到 @capyclaw/suite-kit/host 的 setupSuiteWorkbenchHost。本文件只保留 unkernel 差异：
 * 数据目录解析（profile 的 plugin-data/unkernel）、__host__ 的业务字段、pool 释放。
 */
import os from 'node:os'
import path from 'node:path'
import { setupSuiteWorkbenchHost } from '@capyclaw/suite-kit/host'
import { createLinuxWorkbench } from './workbench.mjs'
import { LINUX_DESCRIPTORS } from './descriptors.mjs'

export const name = 'unkernel-workbench'

/** 平台标准用户数据目录：宿主进程里拿不到 profile 路径时的持久化默认值（不要用 temp）。 */
function userDataDir() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || process.env.APPDATA
    if (base) return path.join(base, 'capyclaw', 'unkernel')
    return path.join(os.homedir(), 'AppData', 'Local', 'capyclaw', 'unkernel')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'capyclaw', 'unkernel')
  }
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
  return path.join(base, 'capyclaw', 'unkernel')
}

/**
 * 窄宿主包里能看到的宿主服务：只为可观测性（进 /api/status 与 __host__），找不到也不报错。
 * 诊断字段按「能力面叫什么」命名；窄包之外的宿主服务不再逐个探测（那是第二份服务解析）。
 */
const HOST_SERVICE_CANDIDATES = ['profileContext', 'workspace', 'workStore', 'editorHost']

function probeHostServices(host) {
  const found = {}
  for (const serviceName of HOST_SERVICE_CANDIDATES) {
    const value = host?.[serviceName] ?? null
    found[serviceName] = Boolean(value)
    if (value && typeof value.dir === 'string' && value.dir) found[`${serviceName}.dir`] = value.dir
  }
  return found
}

/**
 * 工作目录：优先 profile 的 plugin-data/unkernel（/work 与镜像元数据都在这里，重启后还在）。
 * 返回 { dir, source }，source 会进 /api/status.dirs.dataDirSource，方便排查到底走了哪条候选。
 */
function resolveDataDir({ config = {}, host = {} } = {}) {
  if (config.dataDir) return { dir: path.resolve(String(config.dataDir)), source: 'config.dataDir' }
  let profileDir = ''
  try {
    profileDir = host?.profileContext?.dir || ''
  } catch {
    profileDir = ''
  }
  if (profileDir) return { dir: path.join(profileDir, 'plugin-data', 'unkernel'), source: 'profileContext' }
  if (process.env.DSH_PROFILE_DIR) {
    return { dir: path.join(process.env.DSH_PROFILE_DIR, 'plugin-data', 'unkernel'), source: 'env.DSH_PROFILE_DIR' }
  }
  const dshHome = process.env.DSH_HOME || ''
  const profileName = process.env.DSH_PROFILE || ''
  if (dshHome && profileName) {
    return {
      dir: path.join(dshHome, 'profiles', profileName, 'plugin-data', 'unkernel'),
      source: 'env.DSH_HOME+DSH_PROFILE',
    }
  }
  return { dir: userDataDir(), source: 'userDataDir' }
}

/**
 * workbench@1 setup 契约：返回 { registry, url, editorUrl, mountPath, publishDescriptors,
 * hostInfo, afterFaces, dispose }。这里的 `os` 是内核端口，不是节点 os 模块。
 */
export async function setup({ host, os: osPort, log, config = {} } = {}) {
  const handle = setupSuiteWorkbenchHost({ host, os: osPort, log }, config, {
    ns: name,
    suite: 'unkernel',
    mountPath: '/capyclaw/linux',
    title: 'Linux 沙箱',
    /* 会话写闸：非 read 工具执行前把调用者会话认领为 unkernel（plugin-kit 标准写闸，经 suite-kit
     * 在工具注册到 DSH 之前绑定）；没有 exec（MCP/HTTP 形态）不认领、不报错。 */
    bindSessionMode: true,
    createWorkbench: ({ toolHost, serviceHost, config: merged, mountPath, log: workbenchLog }) => {
      const { dir: dataDir, source: dataDirSource } = resolveDataDir({ config: merged, host })
      return createLinuxWorkbench({
        toolHost,
        serviceHost,
        config: { ...merged, mountPath, version: merged.version || '0.1.0' },
        dataDir,
        dataDirSource,
        log: workbenchLog,
      })
    },
  })
  if (handle.bail || !handle.workbench) {
    throw new Error('unkernel-workbench: 前置条件不满足，工作台未挂载（详见 suite-kit 台账 warn）')
  }

  const workbench = handle.workbench
  return {
    registry: workbench.registry,
    url: workbench.app.url,
    editorUrl: workbench.app.url,
    mountPath: handle.mountPath,
    domain: 'unkernel',
    suite: 'unkernel',
    title: 'Linux 沙箱',
    controlMode: 'interface',
    /* 描述符面保持 contract/capabilities.json 原形状；names 交给适配器统一注销。
     * workbench.publishDescriptors 是 async（lib/workbench.mjs），这里必须 await：
     * 2026-12-08 前漏了 await，registered 恒为 undefined → __host__ 的 descriptors.registered 显示 0。 */
    async publishDescriptors({ baseUrl } = {}) {
      const registered = await workbench.publishDescriptors(baseUrl, {})
      return {
        registered: Array.isArray(registered) ? registered.length : (Number(registered) || 0),
        names: LINUX_DESCRIPTORS.map((descriptor) => descriptor.name),
      }
    },
    afterFaces() {
      /* 工具面就位后再登记释放：先 dispose pool，再关 app（close 内部已吞掉重复 close 异常）。 */
      handle.push(() => { workbench.close().catch(() => {}) })
    },
    hostInfo: () => ({
      workDir: workbench.pool.workDir,
      contractVersion: workbench.version,
      limits: workbench.pool.limits(),
      hostServices: probeHostServices(host),
    }),
    dispose: () => handle.release(),
  }
}
