import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { React, mount, findAll, textOf, findButton, findDropZone, flush } from './mini-react.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SOURCE = fs.readFileSync(path.join(HERE, '..', '..', '..', 'official', 'capyclaw-publisher', 'client', 'client.js'), 'utf8')
const REAL_FETCH = globalThis.fetch

afterEach(() => {
  globalThis.fetch = REAL_FETCH
})

/** 装上客户端组件，fetch 走路由表桩，返回挂载好的 UI 与调用记录。 */
function boot({ lang = 'zh', routes = {}, install } = {}) {
  let loaded = null
  new Function('window', SOURCE)({ __ModuleLoader__: { load(definition) { loaded = definition } } })

  const dictionaries = {}
  const slots = []
  const calls = []
  const locale = {
    register(namespace, language, dict) {
      dictionaries[language] = dict
      return () => {}
    },
    bind: () => (key) => (dictionaries[lang] || {})[key] ?? key,
    getSnapshot: () => ({ revision: 1, language: lang }),
    subscribe: () => () => {},
  }
  const ctx = {
    effect(fn) {
      fn()
      return () => {}
    },
    locale,
    slots: {
      inject(name, factory) {
        slots.push({ name, factory })
      },
      register(definition, component) {
        return { definition, component }
      },
    },
  }

  const module = loaded.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  module.apply(ctx)
  const component = slots[0].factory().component

  globalThis.fetch = async (url, init) => {
    const route = String(url).split('/').pop()
    calls.push({ route, url: String(url), init })
    const handler = routes[route]
    if (handler === undefined) throw new Error(`unexpected fetch: ${url}`)
    const payload = typeof handler === 'function' ? handler(init) : handler
    return { ok: true, status: 200, async json() { return payload } }
  }

  const installs = []
  const ui = mount(component, {
    install: install || ((spec) => installs.push(spec)),
    locale,
  })
  return { ui, calls, dictionaries, installs }
}

const PREVIEW = {
  ok: true,
  token: 'token-1',
  name: '@test/demo-plugin',
  version: '0.1.0',
  description: 'demo',
  files: 3,
  hasNodeModules: true,
  plan: { mode: 'first', version: '0.1.0', latest: null },
  latest: null,
  blocking: [],
  warnings: [],
}

const HEALTH = {
  ok: true,
  contractVersion: '1.0.0',
  packageVersion: '0.1.2',
  features: ['dry-run', 'orphan-sweep'],
  npm: { ok: true, user: 'maple496' },
  pending: 0,
  recent: [],
}

function dropFile(ui, file) {
  const zone = findDropZone(ui.tree)
  assert.ok(zone, '没找到拖拽区')
  zone.props.onDrop({
    preventDefault() {},
    stopPropagation() {},
    dataTransfer: { files: [file] },
  })
}

test('流程：健康态显示 npm 身份与宿主版本', async () => {
  const { ui } = boot({ routes: { health: HEALTH } })
  await flush()
  const text = textOf(ui.tree).join(' ')
  assert.match(text, /npm 身份 maple496/)
  assert.match(text, /publisher 0\.1\.2/)
})

test('流程：宿主没声明 dry-run 特性时不显示预演按钮（页面比宿主新的兼容）', async () => {
  const legacy = { ...HEALTH }
  delete legacy.features
  const { ui } = boot({ routes: { health: legacy, prepare: PREVIEW } })
  await flush()
  dropFile(ui, { name: 'demo.zip', size: 1024 })
  await flush()

  assert.ok(findButton(ui.tree, '发布并更新本机'))
  assert.ok(!findButton(ui.tree, '先预演一遍'))
})

test('流程：拖入 zip → 预检 → 展示版本计划与三个动作', async () => {
  const { ui, calls } = boot({ routes: { health: HEALTH, prepare: PREVIEW } })
  await flush()
  dropFile(ui, { name: 'demo.zip', size: 1024 })
  await flush()

  const prepareCall = calls.find((call) => call.route === 'prepare')
  assert.ok(prepareCall, '没有调用 prepare')
  assert.equal(prepareCall.init.headers['x-dsh-filename'], 'demo.zip')
  assert.equal(prepareCall.init.headers['content-type'], 'application/octet-stream')

  const text = textOf(ui.tree).join(' ')
  assert.match(text, /@test\/demo-plugin/)
  assert.match(text, /首次发布/)
  assert.match(text, /准备就绪/)
  assert.ok(findButton(ui.tree, '发布并更新本机'))
  assert.ok(findButton(ui.tree, '只发布'))
  assert.ok(findButton(ui.tree, '先预演一遍'))
})

test('流程：发布并更新 → npm 成功 → 交给安装器', async () => {
  const routes = {
    health: HEALTH,
    prepare: PREVIEW,
    publish: {
      ok: true,
      name: '@test/demo-plugin',
      version: '0.1.0',
      tag: 'latest',
      url: 'https://www.npmjs.com/package/@test/demo-plugin/v/0.1.0',
      mode: 'first',
      elapsedMs: 1200,
    },
  }
  const { ui, calls, installs } = boot({ routes })
  await flush()
  dropFile(ui, { name: 'demo.zip', size: 1024 })
  await flush()

  const publishButton = findButton(ui.tree, '发布并更新本机')
  publishButton.props.onClick()
  await flush()

  const publishCall = calls.find((call) => call.route === 'publish')
  assert.ok(publishCall)
  const body = JSON.parse(publishCall.init.body)
  assert.equal(body.token, 'token-1')
  assert.equal(body.version, '0.1.0')
  assert.equal(body.dryRun, false)

  const text = textOf(ui.tree).join(' ')
  assert.match(text, /发布成功/)
  assert.deepEqual(installs, [{ spec: '@test/demo-plugin@0.1.0', title: '@test/demo-plugin', version: '0.1.0' }])
})

test('流程：dry-run 不落 registry，也不触发本地安装', async () => {
  const routes = {
    health: HEALTH,
    prepare: PREVIEW,
    publish: { ok: true, dryRun: true, name: '@test/demo-plugin', version: '0.1.0', tag: 'latest', elapsedMs: 900 },
  }
  const { ui, calls, installs } = boot({ routes })
  await flush()
  dropFile(ui, { name: 'demo.zip', size: 1024 })
  await flush()

  findButton(ui.tree, '先预演一遍').props.onClick()
  await flush()

  const publishCall = calls.find((call) => call.route === 'publish')
  assert.equal(JSON.parse(publishCall.init.body).dryRun, true)
  const text = textOf(ui.tree).join(' ')
  assert.match(text, /预演通过/)
  assert.match(text, /还没有真的发布/)
  assert.equal(installs.length, 0)
  // 预演通过后仍可「只发布」
  assert.ok(findButton(ui.tree, '只发布'))
})

test('流程：预检被闸门拦住 → 中文原因、不出现发布按钮', async () => {
  const routes = {
    health: HEALTH,
    prepare: {
      ok: false,
      error: 'gate-failed',
      message: 'package.json 缺少 publishConfig.access',
      blocking: ['package.json 缺少 publishConfig.access'],
    },
  }
  const { ui, calls } = boot({ routes })
  await flush()
  dropFile(ui, { name: 'demo.zip', size: 1024 })
  await flush()

  const text = textOf(ui.tree).join(' ')
  assert.match(text, /这个包没通过发布闸/)
  assert.equal(findButton(ui.tree, '发布并更新本机'), undefined)
  assert.equal(calls.some((call) => call.route === 'publish'), false)
  assert.ok(findButton(ui.tree, '换一个包'))
})

test('流程：不支持的文件在本地就被拦住，不发请求', async () => {
  const { ui, calls } = boot({ routes: { health: HEALTH } })
  await flush()
  dropFile(ui, { name: 'notes.txt', size: 10 })
  await flush()

  const text = textOf(ui.tree).join(' ')
  assert.match(text, /不支持的文件类型/)
  assert.equal(calls.some((call) => call.route === 'prepare'), false)
})

test('流程：超过 32MB 的包本地拒绝', async () => {
  const { ui, calls } = boot({ routes: { health: HEALTH } })
  await flush()
  dropFile(ui, { name: 'huge.zip', size: 40 * 1024 * 1024 })
  await flush()

  assert.match(textOf(ui.tree).join(' '), /32 MB/)
  assert.equal(calls.some((call) => call.route === 'prepare'), false)
})

test('流程：健康检查失败 → 显示离线提示而不是白屏', async () => {
  const { ui } = boot({
    routes: {
      health: () => {
        throw new Error('down')
      },
    },
  })
  await flush()
  const text = textOf(ui.tree).join(' ')
  assert.match(text, /没有连上宿主路由/)
  // 离线时也要能看出是哪个面板（tab 由宿主渲染，这里至少别崩）
  assert.equal(findDropZone(ui.tree), undefined)
})

test('流程：英文界面下错误也走英文文案', async () => {
  const routes = {
    health: { ...HEALTH, npm: { ok: false, hint: 'npm whoami 失败' } },
    prepare: { ok: false, error: 'unpack-failed', message: '压缩包解不开。' },
  }
  const { ui } = boot({ lang: 'en', routes })
  await flush()
  dropFile(ui, { name: 'demo.zip', size: 1024 })
  await flush()

  const text = textOf(ui.tree).join(' ')
  assert.match(text, /Could not unpack the archive/)
  assert.equal(/压缩包/.test(text), false)
  assert.match(text, /npm is not logged in/)
})

test('流程：发布失败后可以重试，staging 还在', async () => {
  const routes = {
    health: HEALTH,
    prepare: PREVIEW,
    publish: { ok: false, error: 'publish-failed', message: 'npm ERR! 403 Forbidden' },
  }
  const { ui, calls } = boot({ routes })
  await flush()
  dropFile(ui, { name: 'demo.zip', size: 1024 })
  await flush()

  findButton(ui.tree, '只发布').props.onClick()
  await flush()

  const text = textOf(ui.tree).join(' ')
  assert.match(text, /npm 拒绝了这次发布/)
  assert.equal(calls.filter((call) => call.route === 'discard').length, 0, '失败时不应丢掉 staging')
  assert.ok(findButton(ui.tree, '换一个包'))
})
