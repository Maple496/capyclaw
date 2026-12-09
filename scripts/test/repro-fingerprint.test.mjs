import assert from 'node:assert/strict'
import test from 'node:test'

import { compareReproFingerprints } from '../checks/repro-compare.mjs'
import { manifestDigest } from '../../tooling/build/lib/repro.mjs'

/** 造一份 check-repro 形状的指纹：两遍一致（模拟通过的单机）。 */
function makeFingerprint(rows, equal = true) {
  const pass = { digest: manifestDigest(rows), files: rows.length, rows }
  return { schema: 1, passes: [{ ...pass }, { ...pass }], equal }
}

function row(file, sha256) {
  return { path: `artifacts/${file}`, kind: 'file', size: sha256.length, sha256 }
}

function baseRows() {
  return [row('framework/package/package.json', 'a'.repeat(64)), row('suites/ppt/package/package.json', 'b'.repeat(64))]
}

test('三台机器指纹一致时通过', () => {
  const rows = baseRows()
  const result = compareReproFingerprints([
    { label: 'ubuntu', fingerprint: makeFingerprint(rows) },
    { label: 'windows', fingerprint: makeFingerprint(rows) },
    { label: 'macos', fingerprint: makeFingerprint(rows) },
  ])
  assert.equal(result.ok, true)
  assert.equal(result.problems.length, 0)
  assert.equal(result.results.length, 3)
  assert.equal(result.results.every((item) => item.same), true)
  assert.equal(result.diffs.length, 0)
})

test('跨机内容漂移时失败并给出差异路径', () => {
  const rows = baseRows()
  const drifted = [rows[0], { ...rows[1], sha256: 'c'.repeat(64) }]
  const result = compareReproFingerprints([
    { label: 'ubuntu', fingerprint: makeFingerprint(rows) },
    { label: 'windows', fingerprint: makeFingerprint(rows) },
    { label: 'macos', fingerprint: makeFingerprint(drifted) },
  ])
  assert.equal(result.ok, false)
  assert.equal(result.problems.length, 1)
  assert.match(result.problems[0], /跨机不一致：macos/)
  assert.equal(result.diffs.length, 1)
  assert.equal(result.diffs[0].label, 'macos')
  assert.equal(result.diffs[0].total, 1)
  assert.equal(result.diffs[0].shown[0].reason, 'content')
  assert.equal(result.diffs[0].shown[0].path, 'artifacts/suites/ppt/package/package.json')
})

test('单机两遍不一致直接判失败（即使该份文件本身完整）', () => {
  const rows = baseRows()
  const result = compareReproFingerprints([
    { label: 'ubuntu', fingerprint: makeFingerprint(rows) },
    { label: 'windows', fingerprint: { ...makeFingerprint(rows), equal: false } },
  ])
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((problem) => /该机两遍干净构建不一致/.test(problem)))
})

test('只有一份指纹时只警告、不判失败（本机手跑用）', () => {
  const result = compareReproFingerprints([{ label: 'ubuntu', fingerprint: makeFingerprint(baseRows()) }])
  assert.equal(result.ok, true)
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /只有一个可用指纹/)
})

test('缺 passes 的文件判失败并说明原因', () => {
  const result = compareReproFingerprints([
    { label: 'ubuntu', fingerprint: { schema: 1, passes: [] } },
    { label: 'windows', fingerprint: makeFingerprint(baseRows()) },
  ])
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((problem) => /passes 为空/.test(problem)))
})

test('只有一遍构建的指纹不可以做跨机对拍', () => {
  const rows = baseRows()
  const pass = { digest: manifestDigest(rows), files: rows.length, rows }
  const result = compareReproFingerprints([
    { label: 'ubuntu', fingerprint: { schema: 1, passes: [pass], equal: null } },
    { label: 'windows', fingerprint: makeFingerprint(rows) },
  ])
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((problem) => /只有 1 遍构建/.test(problem)))
})