/**
 * bump 的两个版本源必须一起动。
 *
 * 背景：suite 的 dsh-suite.json 从成员 package.json 派生，而构建期的
 * check-suite-drift 又要求「成员 package.json 版本 === 它自己 suite 里的自条目」。
 * 只改 package.json 会让下一次 `npm run build` 直接失败（suite 元数据漂移）。
 * 2026-11-09 发基建批次时实际踩到过：editor-host 0.1.3 -> 0.1.4 只改了一半。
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

test('bump 能改 suiteVersion 的两种写法（内联属性 / 提成的常量）', () => {
  /* 2026-11-10 实测：ppt 把 suiteVersion 提成 `const SUITE_VERSION = '…'` 之后，
   * bump 只认 `suiteVersion: '…'`，于是 `bump @capyclaw/ppt-suite` 直接报
   * 「未找到 suiteVersion 声明」——版本就再也改不动了。这里两种形态都验一遍。 */
  const suites = [
    { pkg: '@capyclaw/ppt-suite', file: 'layers/l3-suites/ppt/build/build-plugin.mjs', form: /const SUITE_VERSION\s*=\s*'[^']+'/ },
    { pkg: '@capyclaw/canvas-suite', file: 'layers/l3-suites/canvas/build/build-plugin.mjs', form: /suiteVersion:\s*'[^']+'/ },
  ]
  for (const suite of suites) {
    const source = fs.readFileSync(path.join(ROOT, suite.file), 'utf8')
    assert.match(source, suite.form, `${suite.file} 应有可被 bump 识别的版本声明`)
    const result = spawnSync(process.execPath, ['scripts/release/bump.mjs', suite.pkg, '--set', '9.9.9'], {
      cwd: ROOT,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
    })
    assert.equal(result.status, 0, `${suite.pkg}: ${result.stderr || result.stdout}`)
    assert.match(`${result.stdout}${result.stderr}`, /suiteVersion /,
      `${suite.pkg} 的计划里应有 suiteVersion（否则版本源会在 bump 时漏掉）`)
  }
})

test('bump 同时改 package.json 与 dsh-suite.json 自条目（dry-run 即可看出计划）', () => {
  const targets = componentsWithSelfEntry()
  assert.ok(targets.length > 0, '应至少有一个带自条目的公共插件')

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
      `${target.name} 的计划里应有 dsh-suite.json 自条目，否则下一次 build 会报 suite 元数据漂移`)
  }
})
