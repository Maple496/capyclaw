/**
 * 登录重定向提示 + UA 缓存版本化：纯函数单测（不拉起浏览器）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loginRedirectNote, readUaCache, writeUaCache } from '../src/mcp/engine.mjs'

function tmpDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ua-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  /* 真实布局是 <root>/sessions/<会话>：上层 ua-cache.json 落在 root 下，不会串到别的用例。 */
  const hostDir = path.join(root, 'sessions', 's1')
  fs.mkdirSync(hostDir, { recursive: true })
  return hostDir
}

const REAL_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.4 Safari/537.36'

/* ---- 登录重定向 ---- */

test('loginRedirectNote: 跨域跳到 login.* 时提示登录态失效', () => {
  const note = loginRedirectNote('https://cart.taobao.com/cart.htm', 'https://login.taobao.com/havanaone/login/login.htm?x=1')
  assert.match(note, /登录态已失效/)
  assert.match(note, /login\.taobao\.com/)
})

test('loginRedirectNote: passport / sso 主机也算登录页', () => {
  assert.match(loginRedirectNote('https://a.example.com/x', 'https://passport.example.com/login'), /登录态已失效/)
  assert.match(loginRedirectNote('https://a.example.com/x', 'https://sso.example.com/auth'), /登录态已失效/)
})

test('loginRedirectNote: 同主机（即使落在登录路径）与正常站点都不提示', () => {
  assert.equal(loginRedirectNote('https://www.taobao.com/', 'https://www.taobao.com/login?x=1'), '')
  assert.equal(loginRedirectNote('https://www.taobao.com/', 'https://www.taobao.com/'), '')
  assert.equal(loginRedirectNote('https://s.taobao.com/search?q=a', 'https://s.taobao.com/search?q=a&page=2'), '')
})

test('loginRedirectNote: 非登录页跳转、坏 URL 都返回空串', () => {
  assert.equal(loginRedirectNote('https://a.com/', 'https://www.b.com/'), '')
  assert.equal(loginRedirectNote('not a url', 'https://login.taobao.com/'), '')
  assert.equal(loginRedirectNote('https://a.com/', ''), '')
})

/* ---- UA 缓存 v2 ---- */

/* Chrome 的 UA 字符串按「版本削减」规则报 major.0.0.0，完整版本只在 UA-CH 里。 */
const REDUCED_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36'

test('UA 缓存：写入后可读回 UA 与完整版本（削减版 UA + 真实 build）', (t) => {
  const hostDir = tmpDir(t)
  writeUaCache(hostDir, REDUCED_UA, '156.0.8078.4')
  assert.deepEqual(readUaCache(hostDir), { ua: REDUCED_UA, build: '156.0.8078.4' })
  const saved = JSON.parse(fs.readFileSync(path.join(hostDir, 'ua.json'), 'utf8'))
  assert.equal(saved.version, 2)
  assert.equal(saved.build, '156.0.8078.4')
  assert.equal(saved.ua, REDUCED_UA)
})

test('UA 缓存：没给 build 时从 UA 里取（回落路径）', (t) => {
  const hostDir = tmpDir(t)
  writeUaCache(hostDir, REAL_UA)
  assert.deepEqual(readUaCache(hostDir), { ua: REAL_UA, build: '156.0.8078.4' })
})

test('UA 缓存：旧版（无 version）的被忽略——历史上被自己 patched UA 污染的假版本就此作废', (t) => {
  const hostDir = tmpDir(t)
  fs.writeFileSync(path.join(hostDir, 'ua.json'), JSON.stringify({ ua: 'Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36' }))
  assert.equal(readUaCache(hostDir), null)
})

test('UA 缓存：大版本与 UA 不一致（被手改/换了内核）也被忽略', (t) => {
  const hostDir = tmpDir(t)
  fs.writeFileSync(path.join(hostDir, 'ua.json'), JSON.stringify({ version: 2, ua: REDUCED_UA, build: '1.2.3.4', at: new Date().toISOString() }))
  assert.equal(readUaCache(hostDir), null)
})

test('UA 缓存：形态不合法的 UA 不写入', (t) => {
  const hostDir = tmpDir(t)
  writeUaCache(hostDir, 'Mozilla/5.0 something else')
  assert.equal(readUaCache(hostDir), null)
})
