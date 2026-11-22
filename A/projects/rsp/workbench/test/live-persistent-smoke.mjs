/**
 * 手动冒烟：用真实保险库（~/.dsh-rsp）验证「激活即连」常驻连接。
 * 运行：node test/live-persistent-smoke.mjs
 * 只读验证：startPersistent 不写 vault；结束 close() 断开。不触碰运行中的宿主。
 */
import os from 'node:os'
import path from 'node:path'
import { RspManager } from '../lib/manager.mjs'

const hostDir = process.env.DSH_RSP_HOST_DIR || path.join(os.homedir(), '.dsh-rsp')
const m = new RspManager({ hostDir, logger: (...a) => console.log('[log]', ...a) })
const before = m.status()
console.log('激活前 connected=', before.connected, 'active=', before.remembered.active)
m.startPersistent()
const deadline = Date.now() + 15000
let ok = false
while (Date.now() < deadline) {
  const st = m.status()
  if (st.persistent.connected) { ok = true; break }
  await new Promise((r) => setTimeout(r, 200))
}
const st = m.status('some-brand-new-session')
console.log('常驻 connected=', st.persistent.connected, 'wanted=', st.persistent.wanted)
console.log('新会话视图 connected=', st.connected, 'viaPersistent=', st.viaPersistent, 'target=', st.target && st.target.name)
const c = m.clientFor('some-brand-new-session')
console.log('查看器取帧源=', !!c, 'lastFrame=', c && c.lastFrame ? (c.lastFrame.width + 'x' + c.lastFrame.height) : null)
await m.close()
console.log(ok ? 'SMOKE PASS：激活即连真实目标成功' : 'SMOKE FAIL：15s 内未连上（目标可能离线/锁屏不影响连接）')
process.exit(ok ? 0 : 1)
