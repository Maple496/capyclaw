/**
 * browser 工作台入口契约（workbench@1 迁移后）。
 *
 * 2026-12-02 起浏览器宿主从 raw@1 逃生舱迁到 foundation ABI **workbench@1**：
 *   - 入口 plugin.mjs 只是「转出标准插件定义」，不再是 createPlugin+rawPlugin 包装；
 *   - 宿主自己 createPlugin，声明 id/mountPath/domain 与 setup；
 *   - 多面装配（工具/描述符/自检/表面/台账/释放）由内核适配器完成，
 *     所以单独 import host.apply 只能在 foundation 内核（有 ctx.os）下挂载。
 *
 * 真实 HTTP 拉起属于嵌入式宿主行为，由 e2e L3（hostTemplateSmoke）与
 * layers/l3-suites/browser/test/relay-*.test.mjs 覆盖；本文件只钉入口契约。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKBENCH = path.resolve(HERE, '..', 'artifacts', 'plugin', 'capyclaw-browser-workbench')

test('lib/host.mjs 从入口转出 workbench@1 插件：name / inject / apply', async () => {
  const host = await import(pathToFileURL(path.join(WORKBENCH, 'lib', 'host.mjs')).href)
  assert.equal(host.name, 'browser-workbench-host')
  assert.deepEqual(host.inject, ['os'], 'createPlugin 只注入内核 os；宿主服务由适配器注入到 setup')
  assert.equal(typeof host.apply, 'function')
})

test('产物 plugin.mjs 是标准 ABI 插件声明点，不再生成 raw@1 wrapper', () => {
  const entry = fs.readFileSync(path.join(WORKBENCH, 'plugin.mjs'), 'utf8')
  assert.match(entry, /import \{ createPlugin, workbench \} from '@capyclaw\/foundation\/abi'/, '入口必须从 foundation ABI 导入')
  assert.match(entry, /import \{ activate \} from '\.\/server\/embedded-host\.mjs'/, '入口只从宿主取 setup 回调')
  assert.match(entry, /export const \{ name, inject, apply \} = createPlugin\(/, '入口转出 createPlugin 的插件定义')
  assert.doesNotMatch(entry, /rawPlugin/, '工作台不得再走 raw@1 逃生舱')
})

test('宿主 apply 必须在内核下挂载：没有 ctx.os 时明确报错（不再有独立端口分支）', async (t) => {
  const host = await import(pathToFileURL(path.join(WORKBENCH, 'lib', 'host.mjs')).href)
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-host-'))
  t.after(() => fs.rmSync(hostDir, { recursive: true, force: true }))
  assert.throws(
    () => host.apply({ get: () => null }, { hostDir }),
    /ctx\.os 不可用/,
    'standalone apply 已不是支持形态：嵌入式是唯一生产形态',
  )
})
