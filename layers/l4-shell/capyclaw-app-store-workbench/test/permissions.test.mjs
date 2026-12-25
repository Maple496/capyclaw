/** 权限归一：能力键 → 权限；目录 permissions 归一；从套件清单（含成员 package.json）收集；readPermissions 的三级来源。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { capabilityToPermission, normalizeDeclaredPermissions, mergePermissions, collectSuitePermissions } from '../lib/permissions.mjs'
import { createManifestReader } from '../lib/datadirs.mjs'
import { quiet } from './helpers.mjs'

test('能力键映射与词表外透出；风险排序 high→low', () => {
  assert.deepEqual(capabilityToPermission('os.exec', 'workbench'), { id: 'subprocess', title: '启动子进程（执行系统命令）', risk: 'high', via: 'workbench' })
  assert.equal(capabilityToPermission('host.http').id, 'http')
  assert.equal(capabilityToPermission('tools.descriptors').id, 'tools')
  assert.deepEqual(capabilityToPermission('gpu.compute'), { id: 'gpu.compute', title: 'gpu.compute', risk: 'unknown', via: null })
  const merged = mergePermissions([{ id: 'tools', risk: 'low' }, { id: 'subprocess', risk: 'high' }, { id: 'tools', risk: 'low' }])
  assert.deepEqual(merged.map((p) => p.id), ['subprocess', 'tools'])
})

test('目录 permissions 归一：字符串 / 对象 / 无效条目', () => {
  const out = normalizeDeclaredPermissions(['network', { id: 'microphone', title: '听写' }, { title: 'x' }, 42])
  assert.deepEqual(out.map((p) => [p.id, p.title, p.risk]), [['network', '访问网络', 'medium'], ['microphone', '听写', 'high']])
})

test('collectSuitePermissions：packages.requires + 成员 package.json + 外壳 requires', async () => {
  const suite = {
    packages: {
      '@capyclaw/x-workbench': { role: 'runtime', path: './workbench', requires: { capabilities: { 'host.http': '^1.0.0', 'tools.registry': '^1.0.0' }, '@capyclaw/tool-host': '^1' } },
      '@capyclaw/x-skill': { role: 'skills', path: './skill' },
    },
  }
  const readMemberPackage = async (p) => (p === './workbench' ? { dsh: { requires: { capabilities: { 'os.exec': '^1.0.0', 'os.workbench': '^1.0.0' } } } } : {})
  const out = await collectSuitePermissions(suite, { readMemberPackage, shellRequires: { 'os.exec': '^1' } })
  assert.deepEqual(out.map((p) => `${p.id}:${p.risk}:${p.via}`), ['subprocess:high:@capyclaw/x-workbench', 'http:low:@capyclaw/x-workbench', 'tools:low:@capyclaw/x-workbench', 'workbench:low:@capyclaw/x-workbench'])
  /* 不给 readMemberPackage：只看清单里的 requires（成员 package.json 读不到就跳过，不报错）。 */
  assert.deepEqual((await collectSuitePermissions(suite)).map((p) => p.id), ['http', 'tools'])
})

test('manifestReader.readPermissions：显式清单根（工作区布局/package 布局）→ profile 已装包；id 带路径分隔符拒绝', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-perm-'))
  const profileDir = path.join(root, 'profiles', 'test')
  const manifestRoot = path.join(root, 'manifests')
  const suiteDir = path.join(manifestRoot, 'x')
  mkdirSync(path.join(suiteDir, 'workbench'), { recursive: true })
  writeFileSync(path.join(suiteDir, 'dsh-suite.json'), JSON.stringify({ packages: { '@capyclaw/x-workbench': { path: './workbench', requires: { capabilities: { 'host.http': '^1' } } } } }))
  writeFileSync(path.join(suiteDir, 'workbench', 'package.json'), JSON.stringify({ name: '@capyclaw/x-workbench', dsh: { requires: { capabilities: { 'os.exec': '^1' } } } }))
  /* 同一清单根下的 package 布局（拼装产物形状）。 */
  const builtDir = path.join(manifestRoot, 'y', 'package')
  mkdirSync(builtDir, { recursive: true })
  writeFileSync(path.join(builtDir, 'dsh-suite.json'), JSON.stringify({ packages: { '@capyclaw/y-workbench': { path: './workbench', requires: { capabilities: { 'host.http': '^1' } } } } }))
  mkdirSync(profileDir, { recursive: true })
  const reader = createManifestReader({ manifestRoots: [manifestRoot], profileDir, log: quiet })

  const fromWorkspace = await reader.readPermissions('x')
  assert.deepEqual(fromWorkspace.map((p) => `${p.id}:${p.via}`), ['subprocess:@capyclaw/x-workbench', 'http:@capyclaw/x-workbench'])
  assert.equal(fromWorkspace[0].from, 'manifest')
  assert.deepEqual((await reader.readPermissions('y')).map((p) => `${p.id}:${p.from}`), ['http:manifest'])

  /* 已装包（profile node_modules）优先于工作区：清单路径形状为 ./node_modules/<name>。 */
  const pkgDir = path.join(profileDir, 'node_modules', '@capyclaw', 'x-suite')
  mkdirSync(path.join(pkgDir, 'node_modules', '@capyclaw', 'x-workbench'), { recursive: true })
  writeFileSync(path.join(pkgDir, 'dsh-suite.json'), JSON.stringify({ packages: { '@capyclaw/x-workbench': { path: './node_modules/@capyclaw/x-workbench' } } }))
  writeFileSync(path.join(pkgDir, 'node_modules', '@capyclaw', 'x-workbench', 'package.json'), JSON.stringify({ name: '@capyclaw/x-workbench', dsh: { requires: { capabilities: { 'os.exec': '^1' } } } }))
  const fromInstalled = await reader.readPermissions('x', { packageName: '@capyclaw/x-suite' })
  assert.deepEqual(fromInstalled.map((p) => p.id), ['subprocess'])
  assert.equal(fromInstalled[0].from, 'installed')

  /* 工作区没有、也没装 → []；非法 id → []。 */
  assert.deepEqual(await reader.readPermissions('nope'), [])
  assert.deepEqual(await reader.readPermissions('../etc'), [])
  /* 没给清单根：不隐式探测磁盘或环境变量（reader 只认传入的根）。 */
  const empty = createManifestReader({ profileDir, log: quiet })
  assert.deepEqual(await empty.readPermissions('x'), [])
})
