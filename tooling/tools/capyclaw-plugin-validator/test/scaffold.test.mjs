// 脚手架回归：新生成的插件必须零告警地通过本校验器。
//
// 背景（2026-11-25 实测）：脚手架把依赖范围手抄了一份，没有任何东西看守，停在
// plugin-kit ^0.2.0 / tool-host ^0.1.3 —— 三种类型一生成各吃两条版本告警。
// 这是 M12 的根因（版本停在旧值、无人察觉）换了一层重现；editor-host 更因为不在
// 版本表里而永不告警。现在脚手架直接读 RULES.INFRASTRUCTURE_VERSIONS，这里钉死这条链。
// 放在 validator 而不是 generator 的目录下：它与 versions.test.mjs 看守同一张表，
// 且本包的 test 脚本已挂在 test:all 上，不必再动根 package.json。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RULES, validatePlugin } from '../lib/index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
// test/ → capyclaw-plugin-validator → tools → C → 仓库根（四层 '..'）
const ROOT = resolve(HERE, '..', '..', '..', '..')
const GENERATOR = join(ROOT, 'tooling', 'tools', 'capyclaw-plugin-generator', 'bin', 'create-plugin.mjs')

const TYPES = ['service', 'ui', 'minimal']

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'capyclaw-scaffold-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runGenerator(args, cwd) {
  return spawnSync(process.execPath, [GENERATOR, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  })
}

/** 生成一个插件并返回插件目录（带 suite 时在 plugin/<name> 下，minimal 直接在 <out>/<name>）。 */
function scaffold(t, type) {
  const out = tempDir(t)
  const name = `dsh-scaffold-${type}`
  const result = runGenerator(['--name', name, '--type', type, '--out', out, '--yes'], out)
  assert.equal(result.status, 0, `${type}: ${result.stderr || result.stdout}`)
  return type === 'minimal' ? join(out, name) : join(out, name, 'plugin', name)
}

const readPackage = (pluginDir) => JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))

for (const type of TYPES) {
  test(`${type}: 脚手架产物零告警通过校验，依赖范围逐项等于版本表`, async (t) => {
    const pluginDir = scaffold(t, type)
    for (const [name, range] of Object.entries(readPackage(pluginDir).dependencies)) {
      if (!name.startsWith('@capyclaw/')) continue
      assert.equal(
        range,
        RULES.INFRASTRUCTURE_VERSIONS[name],
        `${name} 声明了 ${range}，版本表里是 ${RULES.INFRASTRUCTURE_VERSIONS[name] ?? '（缺这一项）'}`,
      )
    }
    const result = await validatePlugin(pluginDir)
    assert.equal(result.valid, true, JSON.stringify(result.errors))
    assert.deepEqual(result.warnings, [], '新插件一落地就不该带着告警')
  })
}

for (const type of ['service', 'ui']) {
  test(`${type}: 声明的依赖恰好覆盖生成代码 import 的 @capyclaw 包`, (t) => {
    /* 转发文件（server/shared/*.mjs）只是 `export * from '@capyclaw/<pkg>/…'`：
     * 少声明一个，装完即用时就解析不到；多声明一个是没人用的死依赖。 */
    const pluginDir = scaffold(t, type)
    const declared = Object.keys(readPackage(pluginDir).dependencies).sort()
    const imported = new Set()
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full)
          continue
        }
        if (!entry.name.endsWith('.mjs')) continue
        for (const [, name] of readFileSync(full, 'utf8').matchAll(/from\s+['"](@capyclaw\/[^/'"]+)/g)) {
          imported.add(name)
        }
      }
    }
    walk(pluginDir)
    assert.deepEqual([...imported].sort(), declared)
  })
}

test('不传 --out 时落在当前目录的 ./my-plugins（帮助与交互提示里写的默认值）', (t) => {
  /* HERE 是 bin/ 目录：旧默认值把新插件生成进了脚手架自己的 bin/my-plugins/。 */
  const cwd = tempDir(t)
  const name = 'dsh-scaffold-default-out'
  const result = runGenerator(['--name', name, '--yes'], cwd)
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.ok(existsSync(join(cwd, 'my-plugins', name, 'plugin', name, 'package.json')))
})
