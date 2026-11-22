import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/** 项目根（test/ 的上一级）。 */
const ROOT = resolve(import.meta.dirname, '..')
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8')

/**
 * 版本号三处必须一致：suiteVersion（build 的唯一真源）、PACKAGE_VERSION（workbench 外壳）、
 * package.json version（npm 外壳）。
 *
 * 2026-11-10 的真实事故：手改了前两处、漏了第三处 → 全仓 single-source 测试红 →
 * 另一个会话 `git checkout` 整文件把这行修复和同文件里未提交的改动一起吃掉。
 * 这条测试就是为了让「漏改」当场红，而不是变成别人的 checkout。
 */
test('版本号三处一致：suiteVersion = PACKAGE_VERSION = package.json version', () => {
  const build = read('build/build-plugin.mjs')
  const suiteVersion = /\bconst SUITE_VERSION = '([^']+)'/.exec(build)?.[1]
  const contractVersion = /export const PACKAGE_VERSION = '([^']+)'/.exec(read('src/mcp/contract.mjs'))?.[1]
  const pkgVersion = JSON.parse(read('package.json')).version

  assert.match(suiteVersion || '', /^\d+\.\d+\.\d+$/, 'build-plugin.mjs 应有 const SUITE_VERSION')
  assert.equal(contractVersion, suiteVersion,
    `src/mcp/contract.mjs 的 PACKAGE_VERSION=${contractVersion} 与 suiteVersion=${suiteVersion} 不一致`)
  assert.equal(pkgVersion, suiteVersion,
    `package.json version=${pkgVersion} 与 suiteVersion=${suiteVersion} 不一致`)

  /* suiteVersion 只在这一处声明：config 里引用常量，不许再写一个字符串字面量。 */
  assert.match(build, /suiteVersion:\s*SUITE_VERSION\b/, 'config.suiteVersion 必须引用 SUITE_VERSION 常量')
  assert.doesNotMatch(build, /suiteVersion:\s*'\d+\.\d+\.\d+'/, 'config.suiteVersion 不应再写死字符串')
})

test('修法写在错误里：失败信息必须给出 bump 命令，而不是让人手改三处', () => {
  const build = read('build/build-plugin.mjs')
  assert.match(build, /scripts\/release\/bump\.mjs @capyclaw\/ppt-workbench --set/,
    '版本不一致的报错里应给出 bump 命令')
})

/**
 * 双轨版本节奏：editor（UI 线）独立 semver——版本源是 editorPackage 块里的
 * 字面量（bump @capyclaw/ppt-editor 只改这一处），不跟 workbench 锁步。
 * 兼容判定走契约 major（editor-assets 解析器 + contract-snapshots），不认包版本相等。
 */
test('editor 包独立 semver：版本源是 editorPackage.version 字面量，产物与之一致', () => {
  const build = read('build/build-plugin.mjs')
  const editorBlock = /editorPackage:\s*\{([\s\S]*?)\n\s*\},/.exec(build)?.[1] || ''
  assert.ok(editorBlock, 'build-plugin.mjs 应声明 editorPackage 块')
  const editorVersion = /\bversion:\s*'(\d+\.\d+\.\d+)'/.exec(editorBlock)?.[1]
  assert.ok(editorVersion, 'editorPackage.version 必须是独立 semver 字面量（UI 线自己的版本源）')
  assert.doesNotMatch(editorBlock, /version:\s*SUITE_VERSION\b/, 'editor 版本不应再引用 SUITE_VERSION（锁步已解除）')

  const editorPkg = resolve(ROOT, 'artifacts/plugin/capyclaw-ppt-editor/package.json')
  try {
    const pkg = JSON.parse(readFileSync(editorPkg, 'utf8'))
    assert.equal(pkg.version, editorVersion, 'editor 产物版本必须与 editorPackage.version 一致')
    assert.equal(pkg.name, '@capyclaw/ppt-editor')
  } catch (e) {
    if (e.code !== 'ENOENT') throw e /* 产物未构建时跳过（构建后由流水线 sanity 强校验） */
  }
})
