/**
 * 有头/无头「形态默认」单测（真引擎懒启动，不拉浏览器窗口）：
 * 嵌入主区（有 serviceHost）默认无头——主区即实时镜像，零弹窗；
 * standalone（无 serviceHost）默认有头可见。
 * 优先级：显式环境变量（两形态调试逃生口）> 嵌入式强制无头（偏好/cordis 配置不生效）；
 * standalone：工作台偏好（engine.json）> 显式 cordis 配置 > 默认有头。
 *
 * 引擎是懒启动的：createBrowserEngine 只 import playwright、建目录，不 launch；
 * 所以这里能直接读 relay.engine.config.headless 而不会弹出真窗口。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKBENCH = path.resolve(HERE, '..', 'artifacts', 'plugin', 'capyclaw-browser-workbench')
const { startRelay } = await import(pathToFileURL(path.join(WORKBENCH, 'server', 'relay.mjs')).href)

function randomPort() {
  return 20000 + Math.floor(Math.random() * 18000)
}

/** 起一个不注入 mock 的 relay（真引擎懒启动），读它解析出的 headless 配置。 */
async function withRelay(testFn, { serviceHost, engineConfig, prefs } = {}) {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-headless-test-'))
  if (prefs) fs.writeFileSync(path.join(hostDir, 'engine.json'), JSON.stringify(prefs))
  const port = randomPort()
  const options = { port, hostDir }
  if (serviceHost !== undefined) options.serviceHost = serviceHost
  if (engineConfig !== undefined) options.engineConfig = engineConfig
  const relay = await startRelay(options)
  try {
    await testFn(relay)
  } finally {
    await relay.stop()
    fs.rmSync(hostDir, { recursive: true, force: true })
  }
}

/** 临时设/清 DSH_BROWSER_HEADLESS，测完还原（避免污染同进程其它用例）。 */
async function withEnvHeadless(value, fn) {
  const saved = process.env.DSH_BROWSER_HEADLESS
  if (value === undefined) delete process.env.DSH_BROWSER_HEADLESS
  else process.env.DSH_BROWSER_HEADLESS = value
  try {
    await fn()
  } finally {
    if (saved === undefined) delete process.env.DSH_BROWSER_HEADLESS
    else process.env.DSH_BROWSER_HEADLESS = saved
  }
}

test('嵌入式（有 serviceHost）默认无头：主区零弹窗', () => withEnvHeadless(undefined, () =>
  withRelay(async (relay) => {
    assert.equal(relay.engine.config.headless, true, '嵌入主区应默认无头')
  }, { serviceHost: {} })))

test('standalone（无 serviceHost）默认有头可见', () => withEnvHeadless(undefined, () =>
  withRelay(async (relay) => {
    assert.equal(relay.engine.config.headless, false, '独立调试应默认有头')
  }, {})))

test('嵌入式强制无头：有头偏好不再弹外部窗口（用户契约 2026-11-17）', () => withEnvHeadless(undefined, () =>
  withRelay(async (relay) => {
    assert.equal(relay.engine.config.headless, true, '嵌入式只在主区镜像，偏好 headless:false 不生效')
  }, { serviceHost: {}, prefs: { headless: false } })))

test('工作台偏好击败形态默认：standalone 但偏好无头 → 无头', () => withEnvHeadless(undefined, () =>
  withRelay(async (relay) => {
    assert.equal(relay.engine.config.headless, true)
  }, { prefs: { headless: true } })))

test('显式环境变量击败形态默认：嵌入 + DSH_BROWSER_HEADLESS=false → 有头', () =>
  withEnvHeadless('false', () => withRelay(async (relay) => {
    assert.equal(relay.engine.config.headless, false, '显式 env 优先于嵌入默认')
  }, { serviceHost: {} })))

test('嵌入式强制无头：显式 cordis 有头配置也不生效（用户契约 beats 配置）', () =>
  withEnvHeadless(undefined, () => withRelay(async (relay) => {
    assert.equal(relay.engine.config.headless, true, '嵌入式用户契约优先于显式配置')
  }, { serviceHost: {}, engineConfig: { headless: false } })))
