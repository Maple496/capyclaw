/**
 * skills-service 发现逻辑回归（P1-10 通用化）：
 *   - 技能包目录只按套件清单 provides.skills 声明发现，不按目录名前缀猜测；
 *   - dsh-suite.json/suite.json（对象形 packages）与 suite-compose.json（数组形）都认；
 *   - 无 path 的 npm 解析风格声明上溯 node_modules 解析；
 *   - dev 树集成：ppt/browser/canvas/rsp/conductor 的技能包都能被发现（不再 ppt 专属）；
 *   - HTTP 面端到端：--providers 显式覆盖 + /healthz、/skills、/skills/:name。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  defaultProviderDirs,
  manifestsUnder,
  skillDirsFromManifest,
} from '../server.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..', 'server.mjs')

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-service-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(obj, null, 2))
}

test('dsh-suite.json 对象形：只认 provides.skills 非空声明', (t) => {
  const root = tmp(t)
  const suiteDir = path.join(root, 'capyclaw-x-suite')
  for (const d of ['skill-a', 'skill-empty', 'runtime']) fs.mkdirSync(path.join(root, d), { recursive: true })
  writeJson(path.join(suiteDir, 'dsh-suite.json'), {
    name: 'x-suite',
    packages: {
      '@x/skill-a': { role: 'skills', path: '../skill-a', provides: { skills: ['a'] } },
      '@x/skill-empty': { role: 'skills', path: '../skill-empty', provides: { skills: [] } },
      '@x/runtime': { role: 'runtime', path: '../runtime', provides: { tools: ['t'] } },
    },
  })
  const dirs = skillDirsFromManifest(path.join(suiteDir, 'dsh-suite.json'))
  assert.deepEqual(dirs, [path.join(root, 'skill-a')])
})

test('suite-compose.json 数组形：entry.path 相对 entry.dir 解析', (t) => {
  const root = tmp(t)
  const base = path.join(root, 'base')
  fs.mkdirSync(path.join(base, 'skill-b'), { recursive: true })
  writeJson(path.join(root, 'suite-compose.json'), {
    ok: true,
    packages: [
      { name: '@x/skill-b', entry: { path: './skill-b', provides: { skills: ['b'] } }, suite: 'x', dir: base },
      { name: '@x/other', entry: { path: './other', provides: {} }, suite: 'x', dir: base },
    ],
  })
  const dirs = skillDirsFromManifest(path.join(root, 'suite-compose.json'))
  assert.deepEqual(dirs, [path.join(base, 'skill-b')])
})

test('无 path 的 npm 解析风格声明：上溯 node_modules 解析', (t) => {
  const root = tmp(t)
  const suiteDir = path.join(root, 'suite')
  const installed = path.join(root, 'node_modules', '@capyclaw', 'fake-skill')
  fs.mkdirSync(installed, { recursive: true })
  fs.writeFileSync(path.join(installed, 'package.json'), '{"name":"@capyclaw/fake-skill","version":"0.0.1"}')
  writeJson(path.join(suiteDir, 'dsh-suite.json'), {
    name: 'x-suite',
    packages: { '@capyclaw/fake-skill': { role: 'skills', provides: { skills: ['fake'] } } },
  })
  const dirs = skillDirsFromManifest(path.join(suiteDir, 'dsh-suite.json'))
  assert.deepEqual(dirs, [installed])
})

test('manifestsUnder：根/直接子目录/@capyclaw 作用域/pnpm 虚拟目录四种布局', (t) => {
  const root = tmp(t)
  writeJson(path.join(root, 'suite-compose.json'), { packages: [] })
  writeJson(path.join(root, 'capyclaw-flat-suite', 'dsh-suite.json'), { packages: {} })
  writeJson(path.join(root, '@capyclaw', 'ppt-suite', 'suite.json'), { packages: {} })
  writeJson(path.join(root, '@capyclaw+canvas-suite@0.1.0', 'node_modules', '@capyclaw', 'canvas-suite', 'dsh-suite.json'), { packages: {} })
  const files = manifestsUnder(root).map((f) => path.relative(root, f)).sort()
  assert.deepEqual(files, [
    path.join('@capyclaw', 'ppt-suite', 'suite.json'),
    path.join('@capyclaw+canvas-suite@0.1.0', 'node_modules', '@capyclaw', 'canvas-suite', 'dsh-suite.json'),
    path.join('capyclaw-flat-suite', 'dsh-suite.json'),
    'suite-compose.json',
  ].sort())
})

test('dev 树集成：各套件声明的技能包都被发现（不再 ppt 专属）', (t) => {
  const projects = path.resolve(HERE, '..', '..', '..', '..', 'A', 'projects')
  if (!fs.existsSync(projects)) return t.skip('无 A/projects dev 树')
  const dirs = defaultProviderDirs()
  const expect = [
    ['ppt', 'artifacts/plugin/capyclaw-ppt-skill-api'],
    ['ppt', 'artifacts/plugin/capyclaw-ppt-skill-proposal'],
    ['browser', 'artifacts/plugin/capyclaw-browser-skill-api'],
    ['browser', 'artifacts/plugin/capyclaw-browser-skill-browser'],
    ['browser', 'artifacts/plugin/capyclaw-browser-skill-ops'],
    ['canvas', 'artifacts/plugin/capyclaw-canvas-skill-api'],
    ['canvas', 'artifacts/plugin/capyclaw-canvas-skill-authoring'],
    ['canvas', 'artifacts/plugin/capyclaw-canvas-skill-canvas'],
    ['canvas', 'artifacts/plugin/capyclaw-canvas-skill-editing'],
    ['rsp', 'skill'],
    ['conductor', 'skill'],
  ].map(([proj, rel]) => path.resolve(projects, proj, rel).toLowerCase())
  const got = dirs.map((d) => d.toLowerCase())
  for (const want of expect) assert.ok(got.includes(want), `应发现 ${want}`)
  assert.equal(new Set(got).size, got.length, '不得重复')
})

test('HTTP 端到端：--providers 覆盖发现，聚合 list/get', async (t) => {
  const root = tmp(t)
  const pluginDir = path.join(root, 'fixture-skill')
  fs.mkdirSync(pluginDir, { recursive: true })
  /* 最小 foundation ABI 形状：apply(ctx) 经 ctx.skills.registerProvider 注册 provider。 */
  fs.writeFileSync(path.join(pluginDir, 'plugin.mjs'), `
export function apply(ctx) {
  ctx.skills.registerProvider(() => ({
    async list() { return [{ name: 'fixture-skill', description: '测试技能' }] },
    async get({ name }) {
      if (name !== 'fixture-skill') throw new Error('未知 skill ' + name)
      return { name, content: '# fixture-skill' }
    },
  }))
  return () => {}
}
`)
  const child = spawn(process.execPath, [SERVER, '--port', '0', '--providers', pluginDir], {
    cwd: path.dirname(SERVER),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => { try { child.kill() } catch { /* 已退出 */ } })
  let out = ''
  child.stdout.on('data', (c) => { out += c })
  child.stderr.on('data', (c) => { out += c })
  const deadline = Date.now() + 20000
  let port = 0
  while (Date.now() < deadline) {
    const hit = /就绪 http:\/\/127\.0\.0\.1:(\d+)\/skills/.exec(out)
    if (hit) { port = Number(hit[1]); break }
    if (child.exitCode !== null) throw new Error(`服务提前退出（${child.exitCode}）：${out}`)
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.ok(port, `服务应在 20s 内就绪：${out}`)
  const base = `http://127.0.0.1:${port}`
  const health = await (await fetch(`${base}/healthz`)).json()
  assert.equal(health.service, 'dsh-skills')
  assert.equal(health.skills, 1)
  const list = await (await fetch(`${base}/skills`)).json()
  assert.deepEqual(list.skills.map((s) => s.name), ['fixture-skill'])
  const one = await (await fetch(`${base}/skills/fixture-skill`)).json()
  assert.equal(one.content, '# fixture-skill')
  const missing = await fetch(`${base}/skills/nope`)
  assert.equal(missing.status, 404)
})