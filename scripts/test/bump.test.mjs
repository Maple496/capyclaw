/**
 * bump 的版本源必须一起动：框架包同时有 package.json 与 dsh-suite.json 自条目。
 *
 * 背景：公共插件的 dsh-suite.json 自条目里记着自己的版本，构建期拼装（assemble-framework）
 * 与发布闸都要求「package.json 版本 === 自条目版本」；只改一半会让下一次拼装直接失败。
 * （2026-11-09 发基建批次时实际踩到过：editor-host 0.1.3 -> 0.1.4 只改了一半。）
 *
 * 2026-12-11：app 套件迁出本仓，桥套件的 suiteVersion 断言随桥构建一起离开本仓；
 * 框架包的 package.json + dsh-suite.json 双版本源仍然在，继续钉住。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..')

/** 有自条目的公共插件（构建期 drift 检查覆盖的那一类）。
 *  2026-12-02 按层布局：公共插件在 layers/<layer>/<pkg>。 */
function componentsWithSelfEntry() {
  const base = path.join(ROOT, 'layers')
  const found = []
  for (const layer of fs.readdirSync(base, { withFileTypes: true })) {
    if (!layer.isDirectory()) continue
    for (const dir of fs.readdirSync(path.join(base, layer.name), { withFileTypes: true })) {
      if (!dir.isDirectory()) continue
      const pkgFile = path.join(base, layer.name, dir.name, 'package.json')
      const suiteFile = path.join(base, layer.name, dir.name, 'dsh-suite.json')
      if (!fs.existsSync(pkgFile) || !fs.existsSync(suiteFile)) continue
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
      const suite = JSON.parse(fs.readFileSync(suiteFile, 'utf8'))
      if (suite?.packages?.[pkg.name]?.version) found.push({ layer: layer.name, dir: dir.name, name: pkg.name })
    }
  }
  return found
}

test('bump 同时改 package.json 与 dsh-suite.json 自条目（dry-run 即可看出计划）', () => {
  const targets = componentsWithSelfEntry()
  assert.ok(targets.length > 0, '应至少有一个带自条目的框架插件')

  for (const target of targets) {
    const result = spawnSync(process.execPath, ['scripts/release/bump.mjs', target.name, 'patch'], {
      cwd: ROOT,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
    })
    assert.equal(result.status, 0, `${target.name}: ${result.stderr || result.stdout}`)
    const out = `${result.stdout}${result.stderr}`
    assert.match(out, new RegExp(`layers/${target.layer}/${target.dir}/package\\.json: version `),
      `${target.name} 的计划里应有 package.json`)
    assert.match(out, new RegExp(`layers/${target.layer}/${target.dir}/dsh-suite\\.json: 自条目 `),
      `${target.name} 的计划里应有 dsh-suite.json 自条目，否则下一次拼装会报版本漂移`)
  }
})

test('框架仓不再有 app 套件的桥构建脚本（套件已迁出）', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'layers/l3-suites')), false)
})
