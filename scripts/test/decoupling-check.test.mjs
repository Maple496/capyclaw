/**
 * 仓界闸契约测试：框架仓不得反向依赖 app 套件仓、不得携带 app 材料。
 * 跑法：node --test scripts/test/decoupling-check.test.mjs（已挂到 npm run test:scripts 与 check:decoupling）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ROOT, auditDecoupling } from '../checks/check-decoupling.mjs'

const APP_REPO = ['capyclaw', 'app', 'suites'].join('-')

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'decoupling-'))
  fs.mkdirSync(path.join(root, 'layers', 'l0-foundation', 'pkg'), { recursive: true })
  fs.mkdirSync(path.join(root, 'scripts', 'checks'), { recursive: true })
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.mkdirSync(path.join(root, 'scripts', 'test'), { recursive: true })
  fs.writeFileSync(path.join(root, 'layers', 'l0-foundation', 'pkg', 'index.mjs'), 'export const ok = true\n', 'utf8')
  fs.writeFileSync(path.join(root, 'scripts', 'checks', 'ok.mjs'), 'console.log("ok")\n', 'utf8')
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'fixture',
    scripts: { check: 'node scripts/checks/ok.mjs' },
    devDependencies: { yaml: '^2.9.1' },
  }, null, 2), 'utf8')
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\nartifacts/\n', 'utf8')
  fs.writeFileSync(path.join(root, '.gitattributes'), '* text=auto eol=lf\n', 'utf8')
  return root
}

function write(root, rel, text) {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}

test('仓界闸：干净夹具通过；docs 与测试目录允许讲述套件仓事实', () => {
  const root = fixture()
  write(root, 'docs/boundary.md', `app 套件在独立仓 ../${APP_REPO}，本仓不引用。\n`)
  write(root, 'scripts/test/example.test.mjs', `const sibling = '${APP_REPO}'\n`)
  write(root, 'scripts/checks/example.test.mjs', `const legacy = 'layers/l3-suites/ppt'\n`)
  const result = auditDecoupling(root)
  assert.deepEqual(result.errors, [])
  assert.ok(result.stats.scannedFiles >= 3)
})

test('仓界闸：生产代码/脚本里出现套件仓目录名 → 报错并给位置', () => {
  const root = fixture()
  write(root, 'layers/l0-foundation/pkg/host.mjs', `// 偷摸去兄弟仓\nconst dir = path.join(root, '..', '${APP_REPO}')\n`)
  write(root, 'scripts/checks/helper.mjs', `export const x = '${APP_REPO}'\n`)
  const { errors } = auditDecoupling(root)
  assert.equal(errors.length, 2)
  assert.ok(errors.some((e) => e.includes('layers/l0-foundation/pkg/host.mjs:2')))
  assert.ok(errors.some((e) => e.includes('scripts/checks/helper.mjs:1')))
})

test('仓界闸：生产代码残留套件时代目录路径（l3-suites / artifacts/suites 等）→ 报错', () => {
  const root = fixture()
  write(root, 'scripts/checks/old-branch.mjs', "const suites = path.join(ROOT, 'artifacts/suites')\nconst legacy = 'layers/l3-suites'\n")
  const { errors } = auditDecoupling(root)
  assert.equal(errors.length, 2)
  assert.ok(errors.some((e) => e.includes('scripts/checks/old-branch.mjs:1') && e.includes('artifacts/suites')))
  assert.ok(errors.some((e) => e.includes('scripts/checks/old-branch.mjs:2') && e.includes('layers/l3-suites')))
  /* 测试文件里的夹具引用不算生产代码耦合。 */
  write(root, 'scripts/test/legacy-fixture.test.mjs', "const legacy = 'layers/l3-suites'\n")
  assert.equal(auditDecoupling(root).errors.length, 2)
})

test('仓界闸：根 package.json 的 scripts/依赖不得写入套件仓；description 说明不算', () => {
  const root = fixture()
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  manifest.description = `app suites live in ${APP_REPO}`
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest, null, 2), 'utf8')
  assert.deepEqual(auditDecoupling(root).errors, [])

  manifest.scripts['verify:apps'] = `node ../${APP_REPO}/scripts/check.mjs`
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest, null, 2), 'utf8')
  const { errors } = auditDecoupling(root)
  assert.equal(errors.length, 1)
  assert.ok(errors[0].includes('package.json 的 scripts/依赖/workspaces'))
})

test('仓界闸：app 清单、l3-suites 目录、套件产物、忽略规则残留都会被拦', () => {
  const root = fixture()
  write(root, 'layers/l4-shell/plugin/capyclaw.app.json', '{}\n')
  fs.mkdirSync(path.join(root, 'layers', 'l3-suites', 'demo'), { recursive: true })
  fs.mkdirSync(path.join(root, 'artifacts', 'suites', 'demo'), { recursive: true })
  write(root, '.gitignore', 'node_modules/\nlayers/l3-suites/*/artifacts/\n')
  const { errors } = auditDecoupling(root)
  assert.ok(errors.some((e) => e.includes('capyclaw.app.json') && e.includes('app 专属清单')))
  assert.ok(errors.some((e) => e.includes('layers/l3-suites 存在')))
  assert.ok(errors.some((e) => e.includes('artifacts/suites 存在')))
  assert.ok(errors.some((e) => e.includes('.gitignore:2') && e.includes('l3-suites')))
})

test('仓界闸：本仓当前状态通过（开发机真源）', () => {
  const { errors, stats } = auditDecoupling(ROOT)
  assert.deepEqual(errors, [])
  assert.ok(stats.scannedFiles > 100, `应扫描到大量框架源码，实际 ${stats.scannedFiles}`)
})
