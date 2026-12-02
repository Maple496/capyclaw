/**
 * 健壮性 / 模糊测试：拖进来的东西可以是任意字节，宿主不能崩、不能挂、不能写出 staging。
 *
 * 这些用例都不碰 npm，也不写真实的 %LOCALAPPDATA%（测试里把它指向临时目录）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { inspectArchive, materialize, safeRelative, storeRoot, unpack } from '../../../official/capyclaw-publisher/server/archive.mjs'
import { MAX_ENTRIES, cleanupStage, prepareUpload, stageUpload } from '../../../official/capyclaw-publisher/server/drop.mjs'
import { makeTarGz } from './fixtures.mjs'

/* 所有 staging 都落在临时目录里，测完删掉。 */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-fuzz-'))
const previousLocalAppData = process.env.LOCALAPPDATA
process.env.LOCALAPPDATA = sandbox

after(() => {
  if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = previousLocalAppData
  fs.rmSync(sandbox, { recursive: true, force: true })
})

function stageDirCount() {
  try {
    return fs.readdirSync(storeRoot()).length
  } catch {
    return 0
  }
}

/* ---- 内存 zip 写入器（store 方式，够用来造合法包与截断包） ---- */
function makeZip(files) {
  const locals = []
  const centrals = []
  let offset = 0

  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8')
    const data = Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content), 'utf8')

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)

    locals.push(local, name, data)
    centrals.push(central, name)
    offset += local.length + name.length + data.length
  }

  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)

  return Buffer.concat([...locals, directory, end])
}

const validZip = makeZip([
  { name: 'pkg/package.json', content: '{"name":"@test/fuzz","version":"1.0.0"}' },
  { name: 'pkg/index.js', content: 'export default 1\n' },
])

/** 固定种子的伪随机：用例可重复，不会今天过明天挂。 */
function seeded(seed) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state
  }
}

test('unpack：随机字节只会抛可读错误，不会崩进程', () => {
  const random = seeded(20261108)
  for (let round = 0; round < 200; round += 1) {
    const length = random() % 4096
    const buffer = Buffer.alloc(length)
    for (let index = 0; index < length; index += 1) buffer[index] = random() % 256

    let error = null
    try {
      unpack(buffer, round % 3 === 0 ? 'package.zip' : round % 3 === 1 ? 'package.tgz' : 'package.tar')
    } catch (thrown) {
      error = thrown
    }
    if (error !== null) {
      assert.ok(error instanceof Error, `第 ${round} 轮抛出的不是 Error：${String(error)}`)
      assert.ok(String(error.message).length > 0, `第 ${round} 轮错误没有消息`)
    }
  }
})

test('unpack：合法 zip 在任意字节处截断都不挂', () => {
  for (let cut = 0; cut < validZip.length; cut += 7) {
    const slice = validZip.subarray(0, cut)
    let entries = null
    let error = null
    try {
      entries = unpack(slice, 'package.zip')
    } catch (thrown) {
      error = thrown
    }
    if (error !== null) {
      assert.ok(error instanceof Error)
      continue
    }
    assert.ok(Array.isArray(entries))
  }
})

test('unpack：zip 尾部的注释与垃圾字节不会让解析器放弃', () => {
  const noisy = Buffer.concat([validZip, Buffer.from('trailing-garbage-bytes')])
  const entries = unpack(noisy, 'package.zip')
  assert.equal(inspectArchive(entries).name, '@test/fuzz')
})

test('unpack：文件长度字段撒谎时不会读越界', () => {
  const lying = Buffer.from(validZip)
  /* 把第一个本地头里的压缩/原始长度改得远超实际字节。 */
  lying.writeUInt32LE(0x7fffffff, 18)
  lying.writeUInt32LE(0x7fffffff, 22)
  const entries = unpack(lying, 'package.zip')
  assert.ok(Array.isArray(entries))
})

test('safeRelative：拒绝穿越、盘符、NUL 与空名', () => {
  for (const entry of ['../evil.txt', 'a/../../evil.txt', 'C:/evil.txt', 'c:\\evil.txt', 'pkg/\0evil', '', '/', './..']) {
    assert.equal(safeRelative(entry), undefined, `${JSON.stringify(entry)} 应被拒绝`)
  }
  assert.equal(safeRelative('pkg/./index.js'), 'pkg/index.js')
  assert.equal(safeRelative('/pkg/index.js'), 'pkg/index.js')
})

test('materialize：穿越条目不会写出 staging 之外', async () => {
  const entries = [
    { path: '../escape.txt', data: Buffer.from('nope') },
    { path: 'pkg/../../escape2.txt', data: Buffer.from('nope') },
    { path: 'C:/escape3.txt', data: Buffer.from('nope') },
    { path: 'pkg/ok.txt', data: Buffer.from('ok') },
  ]
  const dir = await materialize(entries, 'pkg')
  assert.ok(fs.existsSync(path.join(dir, 'ok.txt')))
  assert.equal(fs.existsSync(path.join(storeRoot(), 'escape.txt')), false)
  assert.equal(fs.existsSync(path.join(sandbox, 'escape.txt')), false)
  assert.equal(fs.existsSync(path.join(sandbox, 'escape3.txt')), false)
  cleanupStage({ dir: path.dirname(dir) })
})

test('materialize：同一毫秒的两次上传互不覆盖', async () => {
  const entries = [
    { path: 'pkg/package.json', data: Buffer.from('{"name":"@test/same-ms","version":"1.0.0"}') },
  ]
  const [first, second] = await Promise.all([materialize(entries, 'pkg'), materialize(entries, 'pkg')])
  assert.notEqual(first, second)
  assert.ok(fs.existsSync(path.join(first, 'package.json')))
  assert.ok(fs.existsSync(path.join(second, 'package.json')))
  cleanupStage({ dir: path.dirname(first) })
  cleanupStage({ dir: path.dirname(second) })
})

test('stageUpload：条目数超限时直接拒绝，且不落地任何文件', async () => {
  const files = []
  for (let index = 0; index < MAX_ENTRIES + 1; index += 1) files.push({ name: `pkg/f${index}.txt`, content: 'x' })
  const buffer = makeTarGz(files)
  const before = stageDirCount()

  await assert.rejects(() => stageUpload(buffer, 'package.tgz'), /文件太多/)
  assert.equal(stageDirCount(), before, '超限的包不应该在 staging 里留下目录')
})

test('stageUpload：package.json 坏掉时不留下孤儿目录', async () => {
  const before = stageDirCount()
  const buffer = makeTarGz([{ name: 'pkg/package.json', content: '{"name":"@test/broken",' }])
  await assert.rejects(() => stageUpload(buffer, 'package.tgz'))
  assert.equal(stageDirCount(), before, '解析失败的包不应该留下 staging 目录')
})

test('prepareUpload：预检异常（npm 不可用）时回收 staging', async () => {
  const before = stageDirCount()
  const exploding = async () => {
    throw new Error('npm 拉不起来')
  }
  const buffer = makeTarGz([
    { name: 'pkg/package.json', content: '{"name":"@test/boom","version":"1.0.0","publishConfig":{"access":"public"},"engines":{"dsh":"^0.2.0-rc.2"}}' },
    { name: 'pkg/index.js', content: 'export default 1\n' },
  ])

  await assert.rejects(() => prepareUpload({ token: 't', buffer, filename: 'package.tgz' }, { npm: exploding }), /npm 拉不起来/)
  assert.equal(stageDirCount(), before, '预检抛错后 staging 必须被回收')
})

test('prepareUpload：registry 读不到时返回 registry-unreachable 并回收 staging', async () => {
  const before = stageDirCount()
  const buffer = makeTarGz([
    { name: 'pkg/package.json', content: '{"name":"@test/offline","version":"1.0.0","publishConfig":{"access":"public"},"engines":{"dsh":"^0.2.0-rc.2"}}' },
    { name: 'pkg/index.js', content: 'export default 1\n' },
  ])
  const npm = async () => ({ status: 1, stdout: '', stderr: 'npm error code E500' })

  const { preview } = await prepareUpload({ token: 't', buffer, filename: 'package.tgz' }, { npm })
  assert.equal(preview.ok, false)
  assert.equal(preview.error, 'registry-unreachable')
  assert.equal(stageDirCount(), before + 1, '路由层会在拿到 preview 之后回收这一次 staging')
})
