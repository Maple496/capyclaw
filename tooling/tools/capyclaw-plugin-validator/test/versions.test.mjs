// M12 回归：validator 的基础设施版本表必须覆盖各包的实际版本。
// 包版本 bump 时本测试强制同步更新 INFRASTRUCTURE_VERSIONS，
// 防止版本表再次过期（M12 发现的根因：表停在旧值、无人察觉）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { RULES } from '../lib/index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
// test/ → capyclaw-plugin-validator → tools → C → 仓库根（四层 '..'）
const ROOT = resolve(HERE, '..', '..', '..', '..')
const LAYERS_DIR = join(ROOT, 'layers')

// 按层布局：layers/<layer>/<pkg>（2026-12-02 起不再平铺在 layers/ 下）
function findPackageDir(dirName) {
  for (const layer of readdirSync(LAYERS_DIR)) {
    const candidate = join(LAYERS_DIR, layer, dirName)
    try {
      readFileSync(join(candidate, 'package.json'))
      return candidate
    } catch {}
  }
  return join(LAYERS_DIR, dirName)
}

const EXPECTED_KEYS = [
  '@capyclaw/foundation',
  '@capyclaw/plugin-kit',
  '@capyclaw/service-host',
  '@capyclaw/tool-host',
  '@capyclaw/asset-service',
  '@capyclaw/editor-host',
  '@capyclaw/suite-kit'
]

test('INFRASTRUCTURE_VERSIONS 覆盖全部七个基础设施包', () => {
  assert.deepEqual(
    Object.keys(RULES.INFRASTRUCTURE_VERSIONS).sort(),
    [...EXPECTED_KEYS].sort()
  )
})

for (const name of EXPECTED_KEYS) {
  test(`版本表覆盖 ${name} 的实际版本`, () => {
    const dir = findPackageDir(name.replace('@capyclaw/', 'capyclaw-'))
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    const range = RULES.INFRASTRUCTURE_VERSIONS[name]
    assert.ok(semver.validRange(range), `${name} 表项不是合法 semver 范围：${range}`)
    assert.ok(
      semver.satisfies(pkg.version, range),
      `${name} 实际版本 ${pkg.version} 不被版本表范围 ${range} 覆盖——请同步更新 lib/index.mjs 的 RULES.INFRASTRUCTURE_VERSIONS`
    )
  })
}