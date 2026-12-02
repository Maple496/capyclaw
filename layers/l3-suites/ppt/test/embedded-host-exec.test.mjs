/* 守护：工作台以 workbench@1 标准接口声明，工具面装配（含 exec 透传）只在内核里。
 *
 * 背景：工具实现靠 `exec.agent.session.id` 知道「是哪个会话在调用」。早期生成模板写的是
 * `execute: async (args) => impl(args)` —— exec 被丢掉，于是多会话工作台只能退回
 * 「最近聚焦的窗口」，工具就会改到别的会话的稿子上。
 *
 * 2026-12 起工作台迁移到 workbench@1（唯一适配器：foundation 的
 * lib/adapters/workbench.mjs）：产物入口只声明 identity + setup，宿主只做业务启动，
 * 六个宿主面（工具/描述符/__host__/表面/台账/释放）由适配器经 ctx.os.workbench 装配。
 * 因此本测试同时钉三件事：
 *   1) 产物入口是 workbench@1 标准插件声明（不是 raw@1 逃生舱），domain/requires 正确；
 *   2) 生成宿主只导出业务 setup/activate，不再自带工具注册循环、不再 import 装配库；
 *   3) 装配器两条路径都把 exec 传给 TOOL_IMPL（规范路径由 registerWithDsh 透传，
 *      降级路径逐工具注册时必须写 (args, exec)）。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKBENCH = join(HERE, '..', 'artifacts', 'plugin', 'capyclaw-ppt-workbench')
const ENTRY = join(WORKBENCH, 'plugin.mjs')
const ARTIFACT = join(WORKBENCH, 'server', 'embedded-host.mjs')
const FACES = join(HERE, '..', '..', '..', '..', 'layers', 'l0-foundation', 'capyclaw-foundation', 'lib', 'workbench', 'faces.mjs')

test('工作台以 workbench@1 标准接口声明（装配交给内核适配器）', (t) => {
  if (!existsSync(ARTIFACT) || !existsSync(ENTRY)) {
    t.skip('构建产物不存在（先跑 npm run build:plugin）')
    return
  }
  const entry = readFileSync(ENTRY, 'utf8')
  assert.match(entry, /from '@capyclaw\/foundation\/abi'/, '插件声明必须来自 foundation ABI')
  assert.match(entry, /implements: \[workbench\(\{/, '工作台入口必须声明 workbench@1')
  assert.match(entry, /domain: 'ppt'/, '工作台 domain 必须是 ppt')
  assert.match(entry, /requires: \['os\.workbench@\^1'\]/, '标准接口必须显式 require os.workbench@^1')
  assert.doesNotMatch(entry, /rawPlugin\(/, '不得再走 raw@1 逃生舱')

  const host = readFileSync(ARTIFACT, 'utf8')
  assert.match(host, /export async function setup\(/, '宿主必须导出业务 setup（工作台适配器调用）')
  assert.match(host, /export async function activate\(/, '宿主必须导出 activate（失败留诊断日志后抛回）')
  assert.doesNotMatch(host, /tools\.register\(/, '工具注册循环应只在装配器里有一份')
  assert.doesNotMatch(host, /@capyclaw\/suite-kit/, '应用不得依赖装配库（只允许内核端口 ctx.os.workbench）')
})

test('装配器把 exec 传给工具实现', (t) => {
  if (!existsSync(FACES)) {
    t.skip('装配器实现不存在')
    return
  }
  const text = readFileSync(FACES, 'utf8')
  assert.match(
    text,
    /execute:\s*async\s*\(args,\s*exec\)\s*=>\s*registry\.TOOL_IMPL\[tool\.name\]\(args \|\| \{\}, exec\)/,
    '装配器降级路径的 execute 必须接 (args, exec) 并把 exec 传给 TOOL_IMPL',
  )
  assert.match(text, /registerWithDsh\(\{\s*tools,\s*systemPrompt\s*\}/, '规范路径必须经 registerWithDsh（它负责 exec 透传）')
})
