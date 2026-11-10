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
