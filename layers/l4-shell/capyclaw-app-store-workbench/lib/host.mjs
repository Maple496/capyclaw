/**
 * workbench@1 的 setup：内核适配器把窄宿主服务包与内核端口传进来，这里只拉起业务。
 * 商店不认领会话模式（bindSessionMode:false）：安装/排序是跨领域管理动作，
 * 不应把调用者会话绑到 store 表面。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { setupSuiteWorkbenchHost } from '@capyclaw/suite-kit/host'
import { createStoreWorkbench } from './workbench.mjs'

export const name = 'app-store-workbench'

/** 找一个 DSH CLI：环境变量 DSH_CLI/DSH_BIN → PATH 里的 dsh → 桌面安装自带的 dsh.cmd/dsh。 */
function resolveDshBin() {
  const fromEnv = process.env.DSH_CLI || process.env.DSH_BIN
  if (fromEnv) return fromEnv
  const exe = process.execPath
  const candidates = []
  if (/DeepSeek Harness(\.exe)?$/i.test(exe)) {
    const root = path.dirname(exe)
    candidates.push(path.join(root, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'), path.join(root, 'resources', 'runtime', 'cli', 'bin', 'dsh'))
  }
  for (const c of candidates) if (existsSync(c)) return c
  return process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
}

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
      /* 进程执行端口（内核 os.exec.spawn）：云端安装后端用它跑 `dsh plugin add/remove`。
       * 未提供时后端显式失败（NO_EXEC_PORT），不直连 child_process。 */
      spawn: typeof os?.exec?.spawn === 'function' ? os.exec.spawn : null,
      /* 宿主注入的 Cordis 服务 pluginManager（foundation 适配器 host.pluginManager）：
       * 具备 installBundle/removeBundle 时优先走它热应用（DSH 0.3.0-rc.5+ HMR）；缺席时回退 os.exec.spawn 的 CLI 路径。 */
      pluginManager: host?.pluginManager || null,
      config: {
        ...(merged || {}),
        mountPath,
        dshBin: (merged || {}).dshBin || resolveDshBin(),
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
