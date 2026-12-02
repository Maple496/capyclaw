/**
 * 把某个会话 profile 里已有的 cookie 灌进共享登录态保险箱。
 *
 * 用途：login-vault 是后加的，老会话的登录态还在 profile 的 Cookies 库里（Chrome 运行时独占，
 * 外面读不了）。这里用引擎自己起一次持久上下文（Playwright 会解密），读出来写进保险箱，
 * 然后再正常挂起。之后任何会话（含新对话）启动都会把这些 cookie 注回去。
 *
 *   node bench/seed-vault.mjs                       # 当前会话 profile
 *   node bench/seed-vault.mjs --host=<hostDir>      # 指定会话目录（<root>/sessions/<sid>）
 */
import path from 'node:path'
import os from 'node:os'

import { createBrowserEngine } from '../src/mcp/engine.mjs'

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a)
    return m ? [m[1], m[2] === undefined ? 'true' : m[2]] : [a, 'true']
  }),
)

const hostDir = args.host
  ? path.resolve(args.host)
  : path.join(os.homedir(), '.dsh-browser-bridge', 'sessions', process.env.DSH_BROWSER_SESSION || 'default')

console.log(`profile host: ${hostDir}`)

const engine = await createBrowserEngine({
  hostDir,
  config: {
    headless: true,
    /* 只为读 cookie：不恢复标签、不拟人、不注入 stealth（省一次 UA 对齐重启）。 */
    restoreTabs: false,
    humanize: false,
    stealth: false,
    loginVault: true,
    reapOrphans: false,
  },
})

const before = engine.status().loginVault
await engine.resume()
const after = engine.status().loginVault
await engine.suspend()

console.log('resume:', JSON.stringify(after))
console.log(`vault: ${before.cookies} → ${engine.status().loginVault.cookies} 条 cookie`)
