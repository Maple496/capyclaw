/**
 * service-broker P2 清单回归：
 *   带 UTF-8 BOM 的 services.json / dsh-suite.json 不再让 boot 永久失败
 *   env 值里的 ${PACKAGE_DIR} 与 url/cwd/logFile 一样被展开（原只展开后三者）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadManifest, findSuiteRoot } from '../lib/manifest.mjs'

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-manifest-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const BOM = '\uFEFF'

test('带 BOM 的 services.json 仍能加载（原 JSON.parse 抛 Unexpected token）', (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'services.json')
  fs.writeFileSync(file, BOM + JSON.stringify({ services: [{ id: 'demo', cmd: ['node', 'x.mjs'] }] }))
  const services = loadManifest(file)
  assert.equal(services.length, 1)
  assert.equal(services[0].id, 'demo')
})

test('带 BOM 的 dsh-suite.json 仍被认作套件根', (t) => {
  const dir = tmpDir(t)
  fs.writeFileSync(path.join(dir, 'dsh-suite.json'), BOM + JSON.stringify({ name: 'bom-suite' }))
  fs.writeFileSync(path.join(dir, 'services.json'), JSON.stringify({ services: [] }))
  assert.equal(findSuiteRoot(dir), path.resolve(dir))
})

test('env 值展开 ${PACKAGE_DIR}；url/cwd/cmd 展开不回归', (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'services.json')
  fs.writeFileSync(file, JSON.stringify({
    services: [{
      id: 'demo',
      cmd: ['node', '${PACKAGE_DIR}/x.mjs'],
      url: '${PACKAGE_DIR}/health',
      cwd: '${PACKAGE_DIR}',
      env: { DATA_DIR: '${PACKAGE_DIR}/data', PLAIN: 'no-var', NUM: '42' },
    }],
  }))
  const [service] = loadManifest(file)
  assert.equal(service.env.DATA_DIR, dir + '/data', 'env 必须展开 ${PACKAGE_DIR}')
  assert.equal(service.env.PLAIN, 'no-var', '无变量原样保留')
  assert.equal(service.env.NUM, '42')
  assert.equal(service.url, dir + '/health')
  assert.equal(service.cwd, dir)
  assert.equal(service.cmd[1], dir + '/x.mjs')
})