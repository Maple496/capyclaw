/**
 * D 集镜像自检的测试。
 *
 * 守两件事：
 *   1. `sync-components --check` 是真的只读比对——它必须能发现「D 成品与 C 源不一致」，
 *      而不是像旧实现那样先同步（写盘）再自检，等于自己把要检查的东西修好；
 *   2. 六个基础组件的 D 成品当前与 layers 逐字节一致。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  COMPONENTS,
  checkComponents,
  compare,
  materialize,
} from '../../mirror/scripts/sync-components.mjs'

test('D 成品与 layers 逐字节一致（六个基础组件）', () => {
  const results = checkComponents()
  assert.equal(results.length, COMPONENTS.length)
  for (const { name, problems } of results) {
    assert.deepEqual(problems, [], `${name} 与 C 源不一致：\n${problems.join('\n')}`)
  }
})

test('比对能发现内容漂移、缺文件、多余文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd-mirror-'))
  try {
    const expected = new Map([
      ['package.json', Buffer.from('{"name":"x"}\n')],
      ['lib/a.mjs', Buffer.from('export const a = 1\n')],
    ])
    materialize(dir, expected)
    assert.deepEqual(compare(dir, expected), [], '刚写出来的目录应当一致')

    fs.writeFileSync(path.join(dir, 'lib/a.mjs'), 'export const a = 2\n')
    assert.deepEqual(compare(dir, expected), ['内容不同：lib/a.mjs'])

    fs.writeFileSync(path.join(dir, 'lib/a.mjs'), 'export const a = 1\n')
    fs.rmSync(path.join(dir, 'package.json'))
    assert.deepEqual(compare(dir, expected), ['缺少 package.json'])

    materialize(dir, expected)
    fs.writeFileSync(path.join(dir, 'stale.txt'), 'old\n')
    assert.deepEqual(compare(dir, expected), ['多余文件：stale.txt'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('目录不存在时报缺失，而不是静默通过', () => {
  const dir = path.join(os.tmpdir(), `d-mirror-missing-${process.pid}`)
  fs.rmSync(dir, { recursive: true, force: true })
  const problems = compare(dir, new Map([['package.json', Buffer.from('{}')]]))
  assert.equal(problems.length, 1)
  assert.match(problems[0], /缺少目录/)
})
