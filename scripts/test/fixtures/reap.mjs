/**
 * 测试进程兜底收割器。
 *
 * 为什么需要：`cleanup()` 走的是被测引擎的 stop 逻辑，而 stop 在 borrowed /
 * 身份校验失败时会"成功返回但没杀"。用例失败、超时、或 after 钩子抛错时，
 * 子进程就会漏在机器上占端口、污染后续运行（实测一次全量跑漏了 40 个）。
 *
 * 做法：让夹具在启动时把自己的 pid 追加到 `DSH_TEST_PIDFILE`，本模块在
 * 进程退出时同步 SIGKILL 掉文件里仍然存活的 pid。与引擎逻辑完全解耦。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let installed = false

export function installReaper() {
  if (installed) return process.env.DSH_TEST_PIDFILE
  installed = true
  const file = path.join(os.tmpdir(), `dsh-test-pids-${process.pid}.txt`)
  process.env.DSH_TEST_PIDFILE = file
  fs.writeFileSync(file, '')

  process.on('exit', () => {
    let pids = []
    try {
      pids = fs.readFileSync(file, 'utf8').split(/\s+/).filter(Boolean).map(Number)
    } catch { return }
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 0) continue
      try { process.kill(pid, 'SIGKILL') } catch { /* 已退出 */ }
    }
    try { fs.rmSync(file, { force: true }) } catch { /* 忽略 */ }
  })
  return file
}
