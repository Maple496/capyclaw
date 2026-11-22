/* 守护：插件注册工具时必须把 DSH 的 exec 传下去。
 *
 * 背景：工具实现靠 `exec.agent.session.id` 知道「是哪个会话在调用」。插件入口
 * embedded-host.mjs 由 A/build/bridge-build.mjs 生成，早期模板写的是
 * `execute: async (args) => impl(args)` —— exec 被丢掉，于是多会话工作台只能退回
 * 「最近聚焦的窗口」，工具就会改到别的会话的稿子上。这条测试盯住构建产物，
 * 避免模板被改回去。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const ARTIFACT = join(HERE, '..', 'artifacts', 'plugin', 'capyclaw-ppt-workbench', 'server', 'embedded-host.mjs')

test('插件注册工具时把 exec 传给工具实现', (t) => {
  if (!existsSync(ARTIFACT)) {
    t.skip('构建产物不存在（先跑 npm run build:plugin）')
    return
  }
  const text = readFileSync(ARTIFACT, 'utf8')
  assert.match(
    text,
    /execute:\s*async\s*\(args,\s*exec\)\s*=>\s*registry\.TOOL_IMPL\[tool\.name\]\(args \|\| \{\}, exec\)/,
    'embedded-host 的 execute 必须接 (args, exec) 并把 exec 传给 TOOL_IMPL',
  )
})
