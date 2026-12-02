/**
 * archive.js 的单测：解包、路径安全、插件根识别、落地目录。
 *
 * 这些逻辑是整个拖拽安装的安全边界 —— 一个 `..` 漏过去就是任意目录写。
 * 所以每条拒绝规则都用一个反例钉住，而不是只测happy path。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { inspectArchive, materialize, safeRelative, storeRoot, unpack } from '../src/archive.js'
import { makeTar, makeTgz, makeZip, pluginEntries } from './fixtures.mjs'

const text = (buffer) => buffer.toString('utf8')

test('解包：zip（store / deflate）都能还原出文件与目录', () => {
  for (const method of [0, 8]) {
    const zip = makeZip([
      { path: 'pkg/' },
      { path: 'pkg/package.json', data: '{"name":"x"}' },
      { path: 'pkg/lib/a.js', data: 'export const a = 1\n' },
    ], { method })

    const entries = unpack(zip, 'plugin.zip')
    const files = new Map(entries.filter((entry) => !entry.dir).map((entry) => [entry.path, text(entry.data)]))
    assert.equal(files.get('pkg/package.json'), '{"name":"x"}', `method ${method} 的 package.json 内容不对`)
    assert.equal(files.get('pkg/lib/a.js'), 'export const a = 1\n')
    assert.ok(entries.some((entry) => entry.dir && entry.path === 'pkg/'), '目录条目要保留')
  }
})

test('解包：.tar 与 .tgz 走同一套 tar 解析', () => {
  const files = [
    { path: 'pkg/package.json', data: '{"name":"x"}' },
    { path: 'pkg/cordis.patch.yml', data: '- insert: []\n' },
  ]

  const tar = unpack(makeTar(files), 'plugin.tar')
  assert.deepEqual(tar.map((entry) => entry.path), ['pkg/package.json', 'pkg/cordis.patch.yml'])
  assert.equal(text(tar[0].data), '{"name":"x"}')

  const tgz = unpack(makeTgz(files), 'plugin.tgz')
  assert.deepEqual(tgz.map((entry) => entry.path), ['pkg/package.json', 'pkg/cordis.patch.yml'])
})

test('解包：认不出的格式与不支持的压缩方式都给出可操作的原因', () => {
  assert.throws(
    () => unpack(Buffer.from('随便一段文字'), 'notes.txt'),
    /无法识别的压缩格式/,
  )
  assert.throws(
    () => unpack(Buffer.from('%PDF-1.7 ...'), 'manual.pdf'),
    /无法识别的压缩格式/,
  )
  // method 12 = bzip2，解包器只认 store / deflate
  assert.throws(
    () => unpack(makeZip([{ path: 'pkg/package.json', data: '{}' }], { method: 12 }), 'plugin.zip'),
    /不支持的 ZIP 压缩方式（method 12）/,
  )
})

test('路径安全：绝对路径、盘符、穿越、NUL 一律拒绝', () => {
  assert.equal(safeRelative('pkg/index.js'), 'pkg/index.js')
  assert.equal(safeRelative('pkg\\index.js'), 'pkg/index.js', '反斜杠要归一成 POSIX')
  assert.equal(safeRelative('./pkg/index.js'), 'pkg/index.js')
  assert.equal(safeRelative('pkg//index.js'), 'pkg/index.js', '空段要折叠')

  assert.equal(safeRelative(''), undefined)
  assert.equal(safeRelative('/'), undefined)
  assert.equal(safeRelative('/pkg/index.js'), undefined, '绝对路径条目直接丢弃，不能摊到 store 根上')
  assert.equal(safeRelative('\\\\server\\share\\x.js'), undefined, 'UNC 路径同理')
  assert.equal(safeRelative('..'), undefined)
  assert.equal(safeRelative('../evil.txt'), undefined)
  assert.equal(safeRelative('pkg/../../evil.txt'), undefined)
  assert.equal(safeRelative('C:/Windows/system32/evil.txt'), undefined)
  assert.equal(safeRelative('c:evil.txt'), undefined)
  assert.equal(safeRelative('pkg/\0/index.js'), undefined)
})

test('插件根识别：取最浅的、且优先带 dsh.bundle 的目录', () => {
  const fact = inspectArchive(pluginEntries({ dir: 'capyclaw-x-0.1.0', name: '@capyclaw/x', version: '0.1.0' }))
  assert.deepEqual(fact, {
    dir: 'capyclaw-x-0.1.0',
    name: '@capyclaw/x',
    version: '0.1.0',
    description: '夹具插件',
  })

  // 根目录没有 package.json → 下探到子目录
  const nested = inspectArchive(makeZipEntries(pluginEntries({ dir: 'inner' })))
  assert.equal(nested.dir, 'inner')

  // 外层是「压缩了整个文件夹的父目录」：外层有 package.json 但没声明 bundle，里层才是插件
  const both = [
    { path: 'package.json', data: JSON.stringify({ name: 'wrapper', version: '9.9.9', type: 'module' }) },
    ...pluginEntries({ dir: 'plugin' }),
  ]
  assert.equal(inspectArchive(both).dir, 'plugin', '应优先选出声明了 dsh.bundle 的那一层')
})

function makeZipEntries(entries) {
  return entries.map((entry) => ({ path: entry.path, data: entry.data }))
}

test('插件根识别：三种拒绝理由都说清楚怎么改', () => {
  assert.throws(
    () => inspectArchive([{ path: 'readme.txt', data: Buffer.from('hi') }]),
    /压缩包里没有找到 package\.json/,
  )

  assert.throws(
    () => inspectArchive(pluginEntries({ bundle: false })),
    /没有声明 dsh\.bundle\.patch/,
  )

  assert.throws(
    () => inspectArchive(pluginEntries({ includePatch: false })),
    /插件包缺少补丁文件 \.\/cordis\.patch\.yml。/,
  )

  // 目录太深（depth > MAX_DEPTH=3）不算候选
  assert.throws(
    () => inspectArchive(pluginEntries({ dir: 'a/b/c/d' })),
    /压缩包里没有找到 package\.json/,
  )
})

test('插件根识别：穿越路径里的 package.json 不会被当成候选', () => {
  const entries = [
    { path: '../../evil/package.json', data: JSON.stringify({ name: 'evil' }) },
    { path: '../../evil/cordis.patch.yml', data: '- insert: []\n' },
  ]
  assert.throws(() => inspectArchive(entries), /压缩包里没有找到 package\.json/)
})

test('落地目录：前缀取自 LOCALAPPDATA，且穿越条目不会被写出去', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-drop-store-'))
  const previous = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = base
  try {
    assert.equal(storeRoot(), path.join(base, 'dsh-drop-plugins'))

    const entries = [
      ...pluginEntries({ dir: 'pkg' }),
      { path: '../escape.txt', data: 'nope' },
      { path: '/abs-escape.txt', data: 'nope' },
    ]

    return materialize(entries, 'pkg').then((dir) => {
      assert.ok(dir.startsWith(path.join(base, 'dsh-drop-plugins')), `落地目录越界：${dir}`)
      assert.equal(path.basename(dir), 'pkg')
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name, '@capyclaw/example')
      assert.ok(fs.existsSync(path.join(dir, 'cordis.patch.yml')))

      // 三种越界写法都不该在 store 目录里留下任何东西
      const stray = []
      const walk = (current) => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name)
          if (entry.isDirectory()) walk(full)
          else if (entry.name.includes('escape')) stray.push(full)
        }
      }
      walk(base)
      assert.deepEqual(stray, [])
      assert.equal(fs.existsSync(path.join(base, 'escape.txt')), false)
    })
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous
    fs.rmSync(base, { recursive: true, force: true })
  }
})
