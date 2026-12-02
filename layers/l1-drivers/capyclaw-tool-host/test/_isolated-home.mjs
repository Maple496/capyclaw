/**
 * 会话状态测试隔离（**必须在任何业务 import 之前导入**）。
 *
 * 会话状态从「挂载的服务」降级成 plugin-kit 的共享模块之后，没有注入点可用了：
 * `createModeGate({})` 会直接读 `<DSH_HOME>/capyclaw/session-state.json`。
 * 如果不隔离，测试就会读到开发者本机的真实锁定状态——用例之间还会互相污染。
 *
 * 这个模块只做一件事：把 DSH_HOME 指到一个本次进程专属的临时目录。
 * 用法（文件第一行）：
 *
 *     import './_isolated-home.mjs'
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-host-test-home-'))
process.env.DSH_HOME = home

process.on('exit', () => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* 忽略 */ }
})

export const TEST_DSH_HOME = home