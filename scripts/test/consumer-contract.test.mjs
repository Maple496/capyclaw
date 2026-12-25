/**
 * 跨仓消费者契约验证器的离线单测：导出面解析、消费者 import 扫描、参数解析。
 * 不触碰真实 app 仓，不写任何仓库文件（只读临时夹具）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { auditConsumerAbi, parseArgs, resolvePackageSubpath } from '../verify/consumer-contract.mjs'

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}

test('resolvePackageSubpath：exports 精确子路径、通配子路径、未声明子路径、无 exports 回退', () => {
  const pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'consumer-abi-pkg-'))
  write(path.join(pkg, 'dist', 'index.mjs'), 'export {}\n')
  write(path.join(pkg, 'dist', 'abi.mjs'), 'export {}\n')
  write(path.join(pkg, 'src', 'host', 'x.mjs'), 'export {}\n')
  const manifest = {
    main: './dist/index.mjs',
    exports: {
      '.': { types: './dist/index.d.ts', import: './dist/index.mjs' },
      './abi': './dist/abi.mjs',
      './host/*': './src/host/*.mjs',
    },
  }
  assert.equal(resolvePackageSubpath(pkg, manifest, '').ok, true)
  assert.equal(resolvePackageSubpath(pkg, manifest, 'abi').target, './dist/abi.mjs')
  assert.equal(resolvePackageSubpath(pkg, manifest, 'host/x').target, './src/host/x.mjs')
  const missing = resolvePackageSubpath(pkg, manifest, 'nope')
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /没有声明/)
  /* 不存在于 exports 但文件在磁盘上也不算通过（exports 是唯一入口）。 */
  write(path.join(pkg, 'dist', 'hidden.mjs'), 'export {}\n')
  assert.equal(resolvePackageSubpath(pkg, manifest, 'dist/hidden.mjs').ok, false)
  /* 没有 exports 字段：按子路径文件探测。 */
  assert.equal(resolvePackageSubpath(pkg, {}, 'dist/abi').ok, true)
  assert.equal(resolvePackageSubpath(pkg, {}, 'dist/nope').ok, false)
})

test('auditConsumerAbi：消费者只对框架产物里的包校验；缺导出给文件行号；消费者自有包跳过', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'consumer-abi-audit-'))
  const artifact = path.join(root, 'artifact')
  write(path.join(artifact, 'package.json'), JSON.stringify({ name: '@capyclaw/framework', version: '0.1.0' }))
  write(path.join(artifact, 'node_modules', '@capyclaw', 'foundation', 'package.json'), JSON.stringify({
    name: '@capyclaw/foundation',
    exports: { './abi': './abi/index.mjs', './files': './lib/files.mjs' },
  }))
  write(path.join(artifact, 'node_modules', '@capyclaw', 'foundation', 'abi', 'index.mjs'), 'export {}\n')
  write(path.join(artifact, 'node_modules', '@capyclaw', 'foundation', 'lib', 'files.mjs'), 'export {}\n')

  const consumer = path.join(root, 'consumer')
  write(path.join(consumer, 'layers', 'l3-suites', 'demo', 'workbench', 'lib', 'host.mjs'), [
    "import { x } from '@capyclaw/foundation/abi'",
    "import { y } from '@capyclaw/foundation/removed-subpath'",
    "import { z } from '@capyclaw/document-workbench/session'",
    'const lazy = await import("@capyclaw/foundation/files")',
  ].join('\n') + '\n')
  write(path.join(consumer, 'node_modules', 'ignored', 'x.mjs'), "import '@capyclaw/foundation/removed-subpath'\n")

  const result = auditConsumerAbi({ consumerRoot: consumer, artifactRoot: artifact })
  assert.equal(result.checked, 3)
  assert.equal(result.specifiers.size, 3)
  assert.equal(result.missing.length, 1)
  assert.equal(result.missing[0].specifier, '@capyclaw/foundation/removed-subpath')
  assert.equal(result.missing[0].file, 'layers/l3-suites/demo/workbench/lib/host.mjs')
  assert.equal(result.missing[0].line, 2)
})

test('parseArgs：必须显式给 app-repo；支持重复 consumer-script 与开关', () => {
  assert.deepEqual(parseArgs(['--app-repo', '../apps', '--skip-build', '--consumer-script', 'test:scripts', '--consumer-script=test:suites', '--skip-tests']), {
    appRepo: '../apps', skipBuild: true, noLink: false, skipTests: true, consumerScripts: ['test:scripts', 'test:suites'], help: false,
  })
  assert.equal(parseArgs(['--app-repo=../apps']).appRepo, '../apps')
  assert.throws(() => parseArgs(['--unknown']), /未知参数/)
  assert.throws(() => parseArgs(['--consumer-script', '--skip-tests']), /缺脚本名/)
})
