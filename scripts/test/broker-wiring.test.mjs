/**
 * broker 清单接线单测：套件 patch 插了 broker 之后，broker 必须能找到**套件根**的
 * services.json（而不是自己包内那份空的 services.json 空转）。
 *
 * 回归的缺陷：suite 的 cordis.patch.yml 只插 mcp-client、不插 broker，且 broker 的
 * config.manifest 从未被写过。结果独立端口的 relay 无人拉起，MCP 客户端永久
 * disconnected（canvas 编辑器“断连”的直接原因）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { parse as parseYaml } from 'yaml'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const BROKER_SRC = path.join(ROOT, 'layers/l1-drivers/capyclaw-service-broker')

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 复制 broker 包到 `<suite>/node_modules/@capyclaw/service-broker`，模拟安装态。 */
function stageSuite(t, { withSuiteRoot = true } = {}) {
  const suite = tmp(t, 'broker-suite')
  const target = path.join(suite, 'node_modules', '@capyclaw', 'service-broker')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.cpSync(BROKER_SRC, target, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}node_modules${path.sep}`),
  })
  if (withSuiteRoot) {
    fs.writeFileSync(path.join(suite, 'dsh-suite.json'), JSON.stringify({ name: 'capyclaw-test-suite' }))
    fs.writeFileSync(path.join(suite, 'services.json'), JSON.stringify({
      services: [{
        id: 'test-workbench',
        cmd: ['node', '${PACKAGE_DIR}/node_modules/@capyclaw/test-workbench/server/relay.mjs', '--port', '${PORT}'],
        ports: { main: 39999 },
        url: 'http://127.0.0.1:${PORT}',
        healthPath: '/healthz',
      }],
    }))
  }
  return { suite, target }
}

async function loadManifestModule(target) {
  return import(pathToFileURL(path.join(target, 'lib', 'manifest.mjs')).href)
}

test('findSuiteRoot：从 broker 包目录向上找到同时含 dsh-suite.json + services.json 的套件根', async (t) => {
  const { suite, target } = stageSuite(t)
  const mod = await loadManifestModule(target)
  assert.equal(mod.findSuiteRoot(), path.resolve(suite))
  assert.equal(mod.resolveManifestPath(undefined), path.join(path.resolve(suite), 'services.json'))
})

test('resolveManifestPath：${SUITE_DIR} 展开为套件根，而不是 broker 包内空清单', async (t) => {
  const { suite, target } = stageSuite(t)
  const mod = await loadManifestModule(target)
  assert.equal(
    mod.resolveManifestPath('${SUITE_DIR}/services.json'),
    path.join(path.resolve(suite), 'services.json'),
  )
  const services = mod.loadManifest('${SUITE_DIR}/services.json')
  assert.equal(services.length, 1)
  assert.equal(services[0].id, 'test-workbench')
  /* ${PACKAGE_DIR} 以清单所在目录（套件根）展开 */
  assert.equal(
    path.normalize(services[0].cmd[1]),
    path.join(path.resolve(suite), 'node_modules/@capyclaw/test-workbench/server/relay.mjs'),
  )
})

test('无套件根时退回 broker 包内 services.json（keep standby 语义不变）', async (t) => {
  const { target } = stageSuite(t, { withSuiteRoot: false })
  const mod = await loadManifestModule(target)
  assert.equal(mod.findSuiteRoot(), null)
  assert.equal(mod.resolveManifestPath(undefined), path.join(path.resolve(target), 'services.json'))
  assert.deepEqual(mod.loadManifest(undefined), [], '包内清单为空 → broker standby，不抛错')
})

test('${SUITE_DIR} 无法解析时给出可操作错误（而不是静默空转）', async (t) => {
  const { target } = stageSuite(t, { withSuiteRoot: false })
  delete process.env.DSH_SUITE_DIR
  const mod = await loadManifestModule(target)
  assert.throws(() => mod.resolveManifestPath('${SUITE_DIR}/services.json'), /DSH_SUITE_DIR|找不到套件根/)
})

/* 2026-11-08 起基建行（foundation / service-* / asset-service / editor-host）只由
 * @capyclaw/core 声明，套件 patch 不再重复 insert：两个包声明同一行会让 dsh 的
 * bundle-in-use 守卫判定「仍被别的组合包引用」，于是套件装了就卸不掉。
 * 因此 broker 的接线断言搬到了 core patch，套件这边只断言「没有基建行」。 */
test('套件 patch 不再重复声明基建行（卸载守卫要求）', () => {
  for (const rel of ['layers/l3-suites/canvas/artifacts/plugin/capyclaw-canvas-suite/cordis.patch.yml',
    'layers/l3-suites/ppt/artifacts/plugin/capyclaw-ppt-suite/cordis.patch.yml']) {
    const patchFile = path.join(ROOT, rel)
    if (!fs.existsSync(patchFile)) continue
    const rows = parseYaml(fs.readFileSync(patchFile, 'utf8')).flatMap((op) => op.insert)
    for (const id of ['capyclaw-foundation', 'service-broker', 'service-host', 'asset-service', 'editor-host', 'tool-host']) {
      assert.equal(rows.find((row) => row.id === id), undefined, `${rel} 不得再声明基建行 ${id}`)
    }
    /* 工作台是宿主插件行（挂 /capyclaw/<ns>）；mcp 行已退场——工具在宿主里注册。 */
    assert.ok(rows.some((row) => row.id.endsWith('-workbench')), `${rel} 必须保留工作台宿主行`)
    assert.equal(rows.some((row) => row.id.startsWith('mcp-')), false, `${rel} 不得再有 mcp 行`)
  }
})

test('core patch：broker 行用 discover:suites（多套件共存），且排在 service-host 之后', () => {
  const patchFile = path.join(ROOT, 'mirror/projects/capyclaw-core/src/cordis.patch.yml')
  const doc = parseYaml(fs.readFileSync(patchFile, 'utf8'))
  const rows = doc.flatMap((op) => op.insert)
  const brokerIndex = rows.findIndex((row) => row.id === 'service-broker')
  assert.ok(brokerIndex >= 0, 'core patch 必须插入 service-broker')
  assert.equal(rows[brokerIndex].name, '@capyclaw/service-broker')
  /* 不能再写死单个套件的 manifest：三个套件同 id 的 insert 会被 cordis 折叠成一个
   * 节点，装多个时只有一个套件的服务会被拉起。 */
  assert.equal(rows[brokerIndex].config?.discover, 'suites')
  assert.equal(rows[brokerIndex].config?.manifest, undefined, 'broker 不得绑定单个套件的 manifest')
  /* broker 负责拉起别的服务，必须排在这些服务行之后（cordis 按插入顺序生效）。 */
  for (const id of ['service-host', 'asset-service', 'tool-host']) {
    const index = rows.findIndex((row) => row.id === id)
    assert.ok(index >= 0 && index < brokerIndex, `broker 必须排在 ${id} 之后`)
  }
})
