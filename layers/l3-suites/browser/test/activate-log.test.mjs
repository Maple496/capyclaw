/**
 * activate-error.log 有界化回归（browser embedded-host 审计修复）。
 *
 * 三层覆盖：
 *   1. appendBoundedLog 单元：按行裁 / 按字节裁 / 最新信息可诊断 / 单条超大兜底。
 *   2. embedded-host apply() 失败路径功能测：把 src 宿主模块原样拷到临时目录，
 *      补上构建期才生成的 shared/relay 桩，强制 serviceHost 版本不符触发 activate 抛错，
 *      验证 catch 真的经 appendBoundedLog 落盘且反复失败不无界增长。
 *   3. 静态守护：src embedded-host 用 appendBoundedLog，不再裸 appendFileSync 写该日志。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { appendBoundedLog, ACTIVATE_LOG_MAX_BYTES, ACTIVATE_LOG_MAX_LINES } from '../src/server/activate-log.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_SRC = path.join(HERE, '..', 'src', 'server')

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('appendBoundedLog：少量追加全部保留且以换行结尾', (t) => {
  const dir = tmpDir(t, 'actlog-')
  const file = path.join(dir, 'activate-error.log')
  appendBoundedLog(file, '[t1] error one')
  appendBoundedLog(file, '[t2] error two\n')
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /\[t1\] error one/)
  assert.match(text, /\[t2\] error two/)
  assert.ok(text.endsWith('\n'))
})

test('appendBoundedLog：超字节上限按行保留最近 N 条，最新可诊断', (t) => {
  const dir = tmpDir(t, 'actlog-')
  const file = path.join(dir, 'activate-error.log')
  const opts = { maxBytes: 400, maxLines: 5 }
  for (let i = 0; i < 40; i += 1) appendBoundedLog(file, `[run-${i}] ${'x'.repeat(40)}`, opts)
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(Buffer.byteLength(text, 'utf8') <= 400, '文件不得超过字节上限')
  assert.match(text, /\[run-39\]/, '最新一条必须保留')
  assert.doesNotMatch(text, /\[run-0\]/, '最旧的应被裁掉')
  const lines = text.split('\n').filter(Boolean)
  assert.ok(lines.length <= 5, `按行裁剪后不超过 maxLines，实际 ${lines.length}`)
})

test('appendBoundedLog：单条超大的兜底——不写空、保留尾部', (t) => {
  const dir = tmpDir(t, 'actlog-')
  const file = path.join(dir, 'activate-error.log')
  const opts = { maxBytes: 100, maxLines: 5 }
  appendBoundedLog(file, `HUGE ${'y'.repeat(500)} TAIL`, opts)
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(text.length > 0, '单条超大也不能裁成空文件')
  assert.ok(Buffer.byteLength(text, 'utf8') <= 100)
  assert.match(text, /TAIL/, '尾部（最新信息）应保留')
})

test('appendBoundedLog：默认常量下反复失败不无界增长', (t) => {
  const dir = tmpDir(t, 'actlog-')
  const file = path.join(dir, 'activate-error.log')
  const stack = `Error: boom\n${'    at fn (file.mjs:1:1)\n'.repeat(60)}`
  for (let i = 0; i < 400; i += 1) appendBoundedLog(file, `[run-${i}] ${stack}`)
  const size = fs.statSync(file).size
  assert.ok(size <= ACTIVATE_LOG_MAX_BYTES, `默认上限 ${ACTIVATE_LOG_MAX_BYTES}，实际 ${size}`)
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /\[run-399\]/, '最新失败可诊断')
  assert.ok(text.split('\n').filter(Boolean).length <= ACTIVATE_LOG_MAX_LINES)
})

/* 把 src 宿主模块原样 staged 到临时目录，补构建期依赖桩，返回可 import 的 URL。
 * 2026-12-02 起宿主是 workbench@1 标准插件：入口 apply 由 ABI 的 createPlugin 产出
 * （真装配走内核），失败路径落在 export 的 activate() 上；这里直接测 activate。
 * staged 目录没有 node_modules，用最小 ABI 桩让模块可导入（createPlugin/workbench 原样返回定义）。 */
function stageHost(t) {
  const dir = tmpDir(t, 'host-stage-')
  fs.copyFileSync(path.join(SERVER_SRC, 'embedded-host.mjs'), path.join(dir, 'embedded-host.mjs'))
  fs.copyFileSync(path.join(SERVER_SRC, 'activate-log.mjs'), path.join(dir, 'activate-log.mjs'))
  fs.writeFileSync(path.join(dir, 'relay.mjs'), 'export async function startRelay() { return { tools: null, url: "http://x", editorUrl: "http://x", mode: "standalone", stop: async () => {} } }\n')
  fs.mkdirSync(path.join(dir, 'shared', 'kit', 'store'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'shared', 'kit', 'store', 'session-state.mjs'),
    'export function sessionState() { return { getMeta: () => null, setMeta: () => {} } }\n')
  fs.mkdirSync(path.join(dir, 'shared', 'kit', 'service'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'shared', 'kit', 'service', 'api.mjs'),
    'export function assertServiceApi(service, { name, major }) {\n' +
    '  const got = service && service.apiVersion && service.apiVersion.major\n' +
    '  if (got !== major) throw new Error("service " + name + " api major mismatch want=" + major + " got=" + got + " tag=" + (service && service.tag) + " " + "x".repeat(2048))\n' +
    '}\n')
  const abiDir = path.join(dir, 'node_modules', '@capyclaw', 'foundation')
  fs.mkdirSync(abiDir, { recursive: true })
  fs.writeFileSync(path.join(abiDir, 'package.json'), JSON.stringify({
    name: '@capyclaw/foundation',
    version: '0.1.21',
    type: 'module',
    exports: { './abi': './abi.mjs' },
  }))
  fs.writeFileSync(path.join(abiDir, 'abi.mjs'),
    'export const createPlugin = (definition) => definition\n' +
    'export const workbench = (options) => ({ kind: "workbench@1", ...options })\n')
  return pathToFileURL(path.join(dir, 'embedded-host.mjs')).href
}

test('embedded-host activate() 失败路径：经 appendBoundedLog 落盘且反复失败有界', async (t) => {
  const hostUrl = stageHost(t)
  const { activate } = await import(hostUrl)
  const logDir = tmpDir(t, 'host-log-')
  const hostFor = (tag) => ({ serviceHost: { apiVersion: { major: 99 }, tag } })

  /* 单次失败：栈落盘、可诊断、错误照常向上抛。 */
  await assert.rejects(() => activate({ config: { hostDir: logDir }, host: hostFor('first') }), /mismatch/)
  const logFile = path.join(logDir, 'activate-error.log')
  assert.ok(fs.existsSync(logFile), '失败应写 activate-error.log')
  assert.match(fs.readFileSync(logFile, 'utf8'), /tag=first/, '失败根因可诊断')

  /* 反复失败：每条 ~2.7KB，200 次远超 256KB，验证有界且保留最新。 */
  for (let i = 0; i < 200; i += 1) {
    await assert.rejects(() => activate({ config: { hostDir: logDir }, host: hostFor('run-' + i) }), /mismatch/)
  }
  const size = fs.statSync(logFile).size
  assert.ok(size <= ACTIVATE_LOG_MAX_BYTES, '反复失败后日志应有界（≤' + ACTIVATE_LOG_MAX_BYTES + '），实际 ' + size)
  const text = fs.readFileSync(logFile, 'utf8')
  assert.match(text, /tag=run-199/, '最新失败保留')
  assert.doesNotMatch(text, /tag=run-0\b/, '最旧失败被裁掉')
})

test('静态守护：src embedded-host 用 appendBoundedLog，不裸 appendFileSync 写 activate-error.log', () => {
  const src = fs.readFileSync(path.join(SERVER_SRC, 'embedded-host.mjs'), 'utf8')
  assert.match(src, /import\s*\{\s*appendBoundedLog\s*\}\s*from\s*'\.\/activate-log\.mjs'/, '应引入有界写入模块')
  assert.match(src, /appendBoundedLog\(\s*path\.join\(hostDir,\s*'activate-error\.log'\)/, 'activate-error.log 应经 appendBoundedLog 写')
  assert.doesNotMatch(src, /appendFileSync\(\s*path\.join\(hostDir,\s*'activate-error\.log'\)/, '不应再裸 appendFileSync 写该日志')
})