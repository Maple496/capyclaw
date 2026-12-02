/**
 * activate-error.log 有界化回归（wall embedded-host 审计修复，做法同 browser）。
 *
 * 三层覆盖：
 *   1. appendBoundedLog 单元：按行裁 / 按字节裁 / 最新信息可诊断 / 单条超大兜底。
 *   2. embedded-host apply() 失败路径功能测：src 宿主模块原样拷到临时目录，补构建期
 *      shared/relay 桩，强制 serviceHost 版本不符触发 activate 抛错，验证 catch 经
 *      appendBoundedLog 落盘且反复失败不无界增长。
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
  const dir = tmpDir(t, 'wall-actlog-')
  const file = path.join(dir, 'activate-error.log')
  appendBoundedLog(file, '[t1] error one')
  appendBoundedLog(file, '[t2] error two\n')
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /\[t1\] error one/)
  assert.match(text, /\[t2\] error two/)
  assert.ok(text.endsWith('\n'))
})

test('appendBoundedLog：超字节上限按行保留最近 N 条，最新可诊断', (t) => {
  const dir = tmpDir(t, 'wall-actlog-')
  const file = path.join(dir, 'activate-error.log')
  const opts = { maxBytes: 400, maxLines: 5 }
  for (let i = 0; i < 40; i += 1) appendBoundedLog(file, `[run-${i}] ${'x'.repeat(40)}`, opts)
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(Buffer.byteLength(text, 'utf8') <= 400)
  assert.match(text, /\[run-39\]/, '最新一条必须保留')
  assert.doesNotMatch(text, /\[run-0\]/, '最旧的应被裁掉')
  assert.ok(text.split('\n').filter(Boolean).length <= 5)
})

test('appendBoundedLog：单条超大的兜底——不写空、保留尾部', (t) => {
  const dir = tmpDir(t, 'wall-actlog-')
  const file = path.join(dir, 'activate-error.log')
  appendBoundedLog(file, `HUGE ${'y'.repeat(500)} TAIL`, { maxBytes: 100, maxLines: 5 })
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(text.length > 0, '单条超大也不能裁成空文件')
  assert.ok(Buffer.byteLength(text, 'utf8') <= 100)
  assert.match(text, /TAIL/)
})

test('appendBoundedLog：默认常量下反复失败不无界增长', (t) => {
  const dir = tmpDir(t, 'wall-actlog-')
  const file = path.join(dir, 'activate-error.log')
  const stack = `Error: boom\n${'    at fn (file.mjs:1:1)\n'.repeat(60)}`
  for (let i = 0; i < 400; i += 1) appendBoundedLog(file, `[run-${i}] ${stack}`)
  assert.ok(fs.statSync(file).size <= ACTIVATE_LOG_MAX_BYTES)
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /\[run-399\]/)
  assert.ok(text.split('\n').filter(Boolean).length <= ACTIVATE_LOG_MAX_LINES)
})

function stageHost(t) {
  const dir = tmpDir(t, 'wall-host-stage-')
  fs.copyFileSync(path.join(SERVER_SRC, 'embedded-host.mjs'), path.join(dir, 'embedded-host.mjs'))
  fs.copyFileSync(path.join(SERVER_SRC, 'activate-log.mjs'), path.join(dir, 'activate-log.mjs'))
  fs.writeFileSync(path.join(dir, 'relay.mjs'), 'export async function startRelay() { return { url: "http://x", editorUrl: "http://x", mode: "standalone", stop: async () => {} } }\n')
  fs.mkdirSync(path.join(dir, 'shared', 'kit', 'store'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'shared', 'kit', 'store', 'session-state.mjs'),
    'export function sessionState() { return { getMeta: () => null, setMeta: () => {} } }\n')
  fs.mkdirSync(path.join(dir, 'shared', 'kit', 'service'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'shared', 'kit', 'service', 'api.mjs'),
    'export function assertServiceApi(service, { name, major }) {\n' +
    '  const got = service && service.apiVersion && service.apiVersion.major\n' +
    '  if (got !== major) throw new Error(`service ${name} api major mismatch want=${major} got=${got} tag=${service && service.tag} ${"x".repeat(2048)}`)\n' +
    '}\n')
  return pathToFileURL(path.join(dir, 'embedded-host.mjs')).href
}

test('embedded-host activate() 失败路径：经 appendBoundedLog 落盘且反复失败有界', async (t) => {
  const { activate } = await import(stageHost(t))
  const logDir = tmpDir(t, 'wall-host-log-')
  /* 注入宿主的窄包：workbench@1 形态从 host.serviceHost 取服务（不再是原生 ctx）。 */
  const hostFor = (tag) => ({ serviceHost: { apiVersion: { major: 99 }, tag } })

  await assert.rejects(() => activate({ config: { hostDir: logDir }, host: hostFor('first') }), /mismatch/)
  const logFile = path.join(logDir, 'activate-error.log')
  assert.ok(fs.existsSync(logFile))
  assert.match(fs.readFileSync(logFile, 'utf8'), /tag=first/)

  for (let i = 0; i < 200; i += 1) {
    await assert.rejects(() => activate({ config: { hostDir: logDir }, host: hostFor(`run-${i}`) }), /mismatch/)
  }
  const size = fs.statSync(logFile).size
  assert.ok(size <= ACTIVATE_LOG_MAX_BYTES, `反复失败后日志应有界（≤${ACTIVATE_LOG_MAX_BYTES}），实际 ${size}`)
  const text = fs.readFileSync(logFile, 'utf8')
  assert.match(text, /tag=run-199/, '最新失败保留')
  assert.doesNotMatch(text, /tag=run-0\b/, '最旧失败被裁掉')
})

test('静态守护：src embedded-host 用 appendBoundedLog，不裸 appendFileSync 写 activate-error.log', () => {
  const src = fs.readFileSync(path.join(SERVER_SRC, 'embedded-host.mjs'), 'utf8')
  assert.match(src, /import\s*\{\s*appendBoundedLog\s*\}\s*from\s*'\.\/activate-log\.mjs'/)
  assert.match(src, /appendBoundedLog\(\s*path\.join\(hostDir,\s*'activate-error\.log'\)/)
  assert.doesNotMatch(src, /appendFileSync\(\s*path\.join\(hostDir,\s*'activate-error\.log'\)/)
})