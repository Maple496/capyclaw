import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  ERROR_CODES,
  createLoader,
  createPlugin,
  definePlugin,
  skillProvider,
} from '../abi/index.mjs'
import { createSkillAdapter } from '../lib/adapters/skill-provider.mjs'
import { createKernel } from '../lib/kernel.mjs'

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foundation-skill-'))
  const skillDir = path.join(root, 'skills', 'demo')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
    '---',
    'name: demo',
    'description: 演示技能',
    'whenToUse: 需要演示时',
    '---',
    '',
    '# Demo',
    '正文内容',
  ].join('\n'))
  fs.mkdirSync(path.join(root, 'contract'), { recursive: true })
  fs.writeFileSync(path.join(root, 'contract', 'demo.json'), JSON.stringify({ contractVersion: '1.2.3' }))
  return { root, baseUrl: pathToFileURL(path.join(root, 'plugin.mjs')).href }
}

function fakeCtx() {
  const registered = []
  const removed = []
  return {
    registered,
    removed,
    ctx: {
      skills: {
        registerProvider(factory) {
          registered.push(factory())
          return () => removed.push(true)
        },
      },
    },
  }
}

const hostOf = (ctx = {}) => ({
  kind: 'test',
  version: '1.0.0',
  capabilities: () => ({}),
  log: () => null,
  skills: () => ctx.skills,
  tools: () => (ctx.toolHost
    ? { register: (registry, options) => ctx.toolHost.registerWithDsh(null, registry, options) }
    : null),
  http: () => ctx.serviceHost,
  proc: () => ctx.serviceBroker,
  ui: () => ctx.editorHost,
})

test('skill 适配器：注册 provider，list/get 走通并注入契约注记', async () => {
  const { root, baseUrl } = fixture()
  const fake = fakeCtx()
  try {
    const loader = createLoader({
      adapters: { 'skill-provider@1': createSkillAdapter({ host: hostOf(fake.ctx), log: null }) },
      capabilities: { 'os.skills': '1.0.0' },
    })
    const spec = definePlugin({
      name: 'demo-skill',
      requires: ['os.skills@^1'],
      implements: [skillProvider({
        name: 'dsh-demo',
        skill: './skills/demo',
        contract: './contract/demo.json',
        note: (version, skillName) => `契约：${skillName} ${version}`,
        rank: 500,
      })],
    })

    loader.mount(spec, {}, { baseUrl })
    assert.equal(fake.registered.length, 1)
    const provider = fake.registered[0]
    assert.equal(provider.name, 'dsh-demo')

    const list = await provider.list()
    assert.equal(list.length, 1)
    assert.equal(list[0].name, 'demo')
    assert.equal(list[0].rank, 500)
    assert.equal(list[0].provider, 'dsh-demo')
    assert.equal(list[0].source, 'bundled')

    const detail = await provider.get({ name: 'demo' })
    assert.match(detail.content, /# Demo/)
    assert.match(detail.content, /契约：demo 1\.2\.3/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('skill 适配器：缺 ctx.skills 时 E_CAP_MISSING', () => {
  const { root, baseUrl } = fixture()
  try {
    const loader = createLoader({ adapters: { 'skill-provider@1': createSkillAdapter({ host: hostOf({}), log: null }) } })
    const spec = definePlugin({ name: 'demo-skill', implements: [skillProvider({ skill: './skills/demo' })] })
    assert.throws(() => loader.mount(spec, {}, { baseUrl }), (error) => {
      assert.equal(error.code, ERROR_CODES.E_CAP_MISSING)
      return true
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('skill 适配器：dispose 时调用反注册', () => {
  const { root, baseUrl } = fixture()
  const fake = fakeCtx()
  try {
    const loader = createLoader({
      adapters: { 'skill-provider@1': createSkillAdapter({ host: hostOf(fake.ctx), log: null }) },
      capabilities: { 'os.skills': '1.0.0' },
    })
    const spec = definePlugin({ name: 'demo-skill', implements: [skillProvider({ skill: './skills/demo' })] })
    const handle = loader.mount(spec, {}, { baseUrl })
    handle.dispose()
    assert.equal(fake.removed.length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('内核：ctx.os.mount 走通并可在 report 中看到能力与插件', () => {
  const { root, baseUrl } = fixture()
  const fake = fakeCtx()
  try {
    const kernel = createKernel(fake.ctx)
    const spec = definePlugin({
      name: 'demo-skill',
      requires: ['os.skills@^1'],
      implements: [skillProvider({ skill: './skills/demo' })],
    })
    kernel.os.mount(spec, {}, { baseUrl })

    const report = kernel.os.report()
    assert.equal(report.abiVersion, 1)
    assert.equal(report.plugins[0].name, 'demo-skill')
    assert.equal(report.capabilities['os.skills'], '1.0.0')
    assert.ok(report.kernel.uptimeMs >= 0)
    assert.deepEqual(kernel.os.caps.list().sort(), ['os.caps', 'os.events', 'os.exec', 'os.log', 'os.skills', 'os.workbench'])

    kernel.dispose()
    assert.equal(fake.removed.length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('内核：lifecycle-hook 的 onStart/onStop 按顺序执行', async () => {
  const events = []
  const kernel = createKernel({})
  const spec = definePlugin({
    name: 'demo-hooks',
    implements: [{
      kind: 'lifecycle-hook@1',
      onInstall() { events.push('install') },
      onStart() { events.push('start') },
      onStop() { events.push('stop') },
    }],
  })
  const handle = kernel.os.mount(spec)
  await handle.ready
  assert.deepEqual(events, ['start'])
  assert.deepEqual(kernel.os.hooks.list().install, ['demo-hooks'])
  handle.dispose()
  assert.deepEqual(events, ['start', 'stop'])
})

test('createPlugin：apply 返回的 disposer 会真正卸载插件', async () => {
  const { root, baseUrl } = fixture()
  const fake = fakeCtx()
  try {
    const kernel = createKernel(fake.ctx)
    const plugin = createPlugin({
      name: 'demo-skill',
      implements: [skillProvider({ skill: './skills/demo' })],
    }, baseUrl)

    const dispose = plugin.apply({ os: kernel.os })
    assert.equal(typeof dispose, 'function')
    assert.equal(kernel.os.report().plugins.length, 1)
    dispose()
    assert.equal(kernel.os.report().plugins.length, 0)
    assert.equal(fake.removed.length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('host.apply：把 ctx.os 提供给 dsh，dispose 时整体回收', async () => {
  const { apply } = await import('../lib/host.mjs')
  const provided = {}
  const ctx = {
    provide(name, service) {
      provided[name] = service
      return () => { delete provided[name] }
    },
  }
  const dispose = apply(ctx)
  assert.ok(provided.os)
  assert.equal(typeof provided.os.mount, 'function')
  assert.equal(provided.os.abi, 1)
  dispose()
  assert.equal(provided.os, undefined)
})
