/**
 * @capyclaw/core 的测试：清单、patch 行、运行时服务。
 *
 * 直接跑：node test/core.test.mjs（不用 `node --test` CLI，沙箱里 spawn 子进程会 EPERM）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import YAML from 'yaml'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT = path.resolve(HERE, '..')
const SRC = path.join(PROJECT, 'src')
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8')
const pkg = JSON.parse(read('package.json'))
const patchRows = YAML.parse(read('cordis.patch.yml')).flatMap((item) => item.insert ?? [])

test('清单声明 category/platform/bundle', () => {
  assert.equal(pkg.name, '@capyclaw/core')
  assert.equal(pkg.dsh.category, 'service')
  assert.equal(pkg.dsh.platform, 'both')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.publishConfig.access, 'public')
  assert.equal(pkg.private, undefined)
  assert.match(pkg.meta.title, /CapyClaw/)
})

test('patch 恰好声明六行公共基建 + 自己', () => {
  assert.equal(patchRows.length, 7)
  assert.deepEqual(patchRows.map((row) => row.id), [
    'capyclaw-foundation',
    'tool-host',
    'service-host',
    'asset-service',
    'service-broker',
    'editor-host',
    'capyclaw-core',
  ])
})

test('每行的 name 与 id 对应，broker 带 discover: suites', () => {
  const expected = {
    'capyclaw-foundation': '@capyclaw/foundation',
    'tool-host': '@capyclaw/tool-host',
    'service-host': '@capyclaw/service-host',
    'asset-service': '@capyclaw/asset-service',
    'service-broker': '@capyclaw/service-broker',
    'editor-host': '@capyclaw/editor-host',
    'capyclaw-core': '@capyclaw/core',
  }
  for (const row of patchRows) assert.equal(row.name, expected[row.id])
  assert.deepEqual(patchRows.find((row) => row.id === 'service-broker').config, { discover: 'suites' })
})

test('index.js 导出的 ROWS 与 patch 一致', async () => {
  const mod = await import(pathToFileURL(path.join(SRC, 'index.js')).href)
  assert.equal(mod.name, 'capyclaw-core')
  assert.deepEqual([...mod.ROWS], patchRows.map((row) => row.id).filter((id) => id !== 'capyclaw-core'))
})

test('apply 提供 capyclawCore 服务并如实报告未挂载的行', async () => {
  const mod = await import(pathToFileURL(path.join(SRC, 'index.js')).href)
  const provided = new Map()
  const ctx = {
    os: {},
    toolHost: {},
    provide(key, value) { provided.set(key, value); return () => provided.delete(key) },
  }
  const dispose = mod.apply(ctx)
  assert.ok(provided.has('capyclawCore'))
  const service = provided.get('capyclawCore')
  const rows = service.rows()
  assert.equal(rows.length, 6)
  assert.deepEqual(rows.find((row) => row.id === 'tool-host'), { id: 'tool-host', service: 'toolHost', mounted: true })
  assert.deepEqual(service.missing(), ['service-host', 'asset-service', 'service-broker', 'editor-host'])
  dispose()
  assert.equal(provided.has('capyclawCore'), false)
})

test('cordis 风格 ctx：未 inject 的服务访问会抛，apply 与诊断都不得因此崩溃', async () => {
  const mod = await import(pathToFileURL(path.join(SRC, 'index.js')).href)
  const provided = new Map()
  const warn = []
  const base = {
    provide(key, value) { provided.set(key, value); return () => provided.delete(key) },
    log: { warn: (message) => warn.push(message) },
  }
  /* 复刻 cordis 的行为：读未声明 inject 的属性会抛。core 不能声明 inject（它要探测
   * "可选"服务），所以必须走 ctx.reflect.get 而不是 ctx[服务名]。 */
  const ctx = new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (prop === 'reflect') return { get: () => undefined }
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })

  assert.doesNotThrow(() => mod.apply(ctx))
  const service = provided.get('capyclawCore')
  assert.equal(service.rows().length, 6)
  assert.equal(service.missing().length, 6, '什么都没挂时 six 行都应报缺')

  /* 微任务里的自查也不能抛出（真实事故就是这里把宿主带崩的）。 */
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(warn.length, 1, '缺行应告警一次')
})

test('ctx.reflect.get 能读到已挂载的服务', async () => {
  const mod = await import(pathToFileURL(path.join(SRC, 'index.js')).href)
  const provided = new Map()
  const registry = new Map([['toolHost', {}], ['serviceHost', {}]])
  const ctx = {
    reflect: { get: (name) => registry.get(name) },
    provide(key, value) { provided.set(key, value); return () => provided.delete(key) },
  }
  mod.apply(ctx)
  const rows = provided.get('capyclawCore').rows()
  assert.deepEqual(rows.filter((row) => row.mounted).map((row) => row.id), ['tool-host', 'service-host'])
})

test('locale 与清单标题一致，icon 是 24×24 svg', () => {
  const zh = JSON.parse(read('locale/zh.json'))
  assert.equal(zh.meta.title, pkg.meta.title)
  const icon = read('icon.svg')
  assert.match(icon, /<svg[^>]+viewBox="0 0 24 24"/)
})

test('official 成品与源码一致', () => {
  const out = path.resolve(PROJECT, '..', '..', 'official', 'capyclaw-core')
  for (const rel of ['package.json', 'index.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'LICENSE']) {
    const target = path.join(out, rel)
    assert.ok(fs.existsSync(target), `official 缺少 ${rel}`)
    assert.equal(fs.readFileSync(target).compare(fs.readFileSync(path.join(SRC, rel))), 0, `${rel} 与源码不一致`)
  }
})
