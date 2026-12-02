import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  clearVault,
  readVault,
  toSettableCookie,
  vaultFile,
  vaultSummary,
  writeVault,
} from '../src/mcp/login-vault.mjs'

/* hostDir 约定是 <root>/sessions/<会话>；保险箱放在上一级（所有会话共享）。 */
function tmpHost(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const hostDir = path.join(root, 'sessions', 's1')
  fs.mkdirSync(hostDir, { recursive: true })
  return hostDir
}

const NOW = Date.parse('2026-11-18T00:00:00Z')

test('toSettableCookie: 保留会话 cookie，丢弃过期/无名/分区 cookie', () => {
  assert.deepEqual(
    toSettableCookie({ name: 'a', value: '1', domain: '.taobao.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'None' }, NOW),
    { name: 'a', value: '1', domain: '.taobao.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'None' },
  )
  const future = Math.floor(NOW / 1000) + 3600
  assert.ok(toSettableCookie({ name: 'b', value: '2', domain: '.taobao.com', expires: future }, NOW))
  assert.equal(toSettableCookie({ name: 'b', value: '2', domain: '.taobao.com', expires: future - 7200 }, NOW), null)
  assert.equal(toSettableCookie({ name: '', value: 'x', domain: '.taobao.com' }, NOW), null)
  assert.equal(toSettableCookie({ name: 'x', value: 'y' }, NOW), null)
  assert.equal(toSettableCookie({ name: 'p', value: 'y', domain: '.a.com', partitionKey: { topLevelSite: 'https://a.com' } }, NOW), null)
  /* 非法的 sameSite 收敛成 Lax，别让 addCookies 抛错。 */
  assert.equal(toSettableCookie({ name: 's', value: '1', domain: '.a.com', sameSite: 'weird' }, NOW).sameSite, 'Lax')
})

test('readVault: 没有文件 / 坏 JSON / 版本不符都返回空数组', (t) => {
  const hostDir = tmpHost(t)
  assert.deepEqual(readVault(hostDir, NOW), [])
  fs.mkdirSync(path.dirname(vaultFile(hostDir)), { recursive: true })
  fs.writeFileSync(vaultFile(hostDir), '{not json')
  assert.deepEqual(readVault(hostDir, NOW), [])
  fs.writeFileSync(vaultFile(hostDir), JSON.stringify({ version: 99, cookies: [{ name: 'a', value: '1', domain: '.a.com' }] }))
  assert.deepEqual(readVault(hostDir, NOW), [])
})

test('writeVault: 合并而不是覆盖，同键后写生效，过期的不写入', (t) => {
  const hostDir = tmpHost(t)
  const past = Math.floor(NOW / 1000) - 10
  assert.equal(writeVault(hostDir, [
    { name: 'cookie2', value: 'v1', domain: '.taobao.com', path: '/', expires: -1 },
    { name: 'dead', value: 'x', domain: '.taobao.com', expires: past },
  ], NOW), 1)
  assert.equal(writeVault(hostDir, [
    { name: 'cookie2', value: 'v2', domain: '.taobao.com', path: '/', expires: -1 },
    { name: '_tb_token_', value: 't', domain: '.taobao.com', path: '/', expires: -1 },
  ], NOW), 2)
  const cookies = readVault(hostDir, NOW)
  assert.equal(cookies.length, 2)
  assert.equal(cookies.find((c) => c.name === 'cookie2').value, 'v2')
  assert.ok(cookies.some((c) => c.name === '_tb_token_'))
})

test('vaultSummary: 给出条数与保存时间；没有保险箱时为 null', (t) => {
  const hostDir = tmpHost(t)
  assert.equal(vaultSummary(hostDir, NOW), null)
  writeVault(hostDir, [{ name: 'a', value: '1', domain: '.a.com', expires: -1 }], NOW)
  const summary = vaultSummary(hostDir, NOW)
  assert.equal(summary.cookies, 1)
  assert.equal(summary.savedAt, new Date(NOW).toISOString())
})

test('clearVault: 删掉文件后读为空，重复清理不报错', (t) => {
  const hostDir = tmpHost(t)
  writeVault(hostDir, [{ name: 'a', value: '1', domain: '.a.com', expires: -1 }], NOW)
  clearVault(hostDir)
  assert.deepEqual(readVault(hostDir, NOW), [])
  clearVault(hostDir)
})

test('保险箱跨会话共享：不同会话目录读到同一份 cookie', (t) => {
  const hostDir = tmpHost(t)
  writeVault(hostDir, [{ name: 'cookie2', value: 'x', domain: '.taobao.com', expires: -1 }], NOW)
  const other = path.join(path.dirname(hostDir), 's2')
  fs.mkdirSync(other, { recursive: true })
  assert.equal(readVault(other, NOW).length, 1)
})
