/**
 * 进程闸的测试。
 *
 * 闸本身（scripts/checks/check-child-process.mjs）扫全仓，跑一遍就知道结果；
 * 这里守的是「闸还能咬人」——规则被写松、豁免表被滥用、或者有人把整段逻辑
 * 改成永远返回空错误列表时，这些断言会先红。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { allowedEntries, debtEntries, inspectSource, scan } from '../checks/check-child-process.mjs'

const ROOT = path.resolve(import.meta.dirname, '..', '..')

test('全仓扫描零错误：应用层没有未登记的直接 spawn', () => {
  const { errors, warnings, scanned, exempted, debt } = scan()
  assert.deepEqual(errors, [], `进程闸应无错误：\n${errors.join('\n')}`)
  assert.ok(scanned > 100, `应该扫到足够多的源文件，实际 ${scanned}`)
  assert.ok(exempted > 0, '进程边界所有者总要有几处豁免')
  /* P2 迁移完成后债务表必须清零（mail/browser/ppt 都走 os.exec）；任何告警都说明
   * 有人又给应用开了直接 spawn 的口子，或者迁移完成了却没删旧登记。 */
  assert.equal(debt, 0, `应用层不应再有直接 spawn 的债务，实际 ${debt} 处`)
  assert.equal(warnings.length, 0, `进程闸不应有告警：\n${warnings.join('\n')}`)
})

test('闸认得出四种引子进程模块的写法', () => {
  assert.deepEqual(inspectSource("import { spawn } from 'node:child_process'"), ['esm-import'])
  assert.deepEqual(inspectSource("import { exec } from 'child_process'"), ['esm-import-bare'])
  assert.deepEqual(inspectSource("const cp = require('node:child_process')"), ['require'])
  assert.deepEqual(inspectSource("const { spawn } = await import('node:child_process')"), ['dynamic-import'])
  assert.deepEqual(inspectSource("import fs from 'node:fs'\nconst s = spawn('x')"), [])
})

test('闸不误报：注释里提到、或用基建端口代替 spawn', () => {
  assert.deepEqual(inspectSource('// 将来走 node:child_process 之前先看 os.exec'), [])
  assert.deepEqual(inspectSource('const { spawn } = ctx.os.proc'), [])
  assert.deepEqual(inspectSource('serviceBroker.start({ id, command })'), [])
})

test('每条豁免/债务都带具体理由，且债务写明迁移目标', () => {
  for (const [key, reason] of allowedEntries()) {
    assert.match(key, /^(?:layers|mirror|tooling)\//, `${key} 应该是相对仓库根的路径`)
    assert.ok(fs.existsSync(path.join(ROOT, key)), `${key} 的文件不存在，豁免表过期`)
    assert.ok(typeof reason === 'string' && reason.length >= 16, `${key} 的理由太短，等于没写`)
    assert.doesNotMatch(reason, /^(todo|fixme|暂时|以后)/i, `${key} 的理由不能是待办`)
  }
  for (const [key, reason] of debtEntries()) {
    assert.match(key, /^(?:layers|mirror|tooling)\//, `${key} 应该是相对仓库根的路径`)
    assert.ok(fs.existsSync(path.join(ROOT, key)), `${key} 的文件不存在，债务表过期`)
    assert.match(reason, /os\.exec/, `${key} 的债务必须写清迁移目标（os.exec）`)
  }
})

test('os.exec 端口实现必须在豁免表（否则应用无法经由端口执行一次性命令）', () => {
  const key = 'layers/l0-foundation/capyclaw-foundation/lib/subsystems/exec.mjs'
  assert.ok(allowedEntries().has(key), `${key} 不在豁免表：os.exec 的唯一实现必须被承认，且避免被误删`)
  assert.equal(debtEntries().size, 0, 'P2 迁移完成后债务表应为空，新增债务要显式过闸')
})

test('进程边界所有者的名单不含应用套件', () => {
  // 应用套件的入口是 layers/l3-suites 下各 workbench/skill；它们一旦出现，说明
  // 「应用不碰进程」这条规矩被开了后门。
  for (const key of allowedEntries().keys()) {
    if (!key.startsWith('layers/l3-suites/')) continue
    assert.match(key, /^layers\/l3-suites\/rsp-agent-win\//,
      `${key} 不是独立被控端，却在进程边界豁免名单里`)
  }
})
