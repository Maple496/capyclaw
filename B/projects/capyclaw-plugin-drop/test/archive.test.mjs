import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { deflateRawSync, gzipSync } from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ARCHIVE_LOCAL = join(HERE, '..', 'archive.js')
const ARCHIVE = existsSync(ARCHIVE_LOCAL) ? ARCHIVE_LOCAL : join(HERE, '..', 'src', 'archive.js')
const { unpack, materialize, safeRelative, inspectArchive, storeRoot } = await import(pathToFileURL(ARCHIVE).href)

// 每个测试用独立的 LOCALAPPDATA，避免内容地址目录互相污染。
function freshStore() {
  const dir = mkdtempSync(join(tmpdir(), 'drop-test-'))
  process.env.LOCALAPPDATA = dir
  return dir
}

// 构造单条目 ZIP（与 archive.js unzip 读取的字段布局一致；unzip 不校验 crc）。
function makeZip(name, method, comp, uncompSize) {
  const nameBuf = Buffer.from(name, 'utf8')
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0, 6)
  local.writeUInt16LE(method, 8)
  local.writeUInt32LE(0, 14)
  local.writeUInt32LE(comp.length, 18)
  local.writeUInt32LE(uncompSize, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  local.writeUInt16LE(0, 28)
  const localHeader = Buffer.concat([local, nameBuf])

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0, 8)
  central.writeUInt16LE(method, 10)
  central.writeUInt32LE(0, 16)
  central.writeUInt32LE(comp.length, 20)
  central.writeUInt32LE(uncompSize, 24)
  central.writeUInt16LE(nameBuf.length, 28)
  central.writeUInt32LE(0, 42)
  const centralHeader = Buffer.concat([central, nameBuf])

  const cdOffset = localHeader.length + comp.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(centralHeader.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  return Buffer.concat([localHeader, comp, centralHeader, eocd])
}

test('safeRelative 丢弃穿越/绝对路径，归一化分隔符', () => {
  assert.equal(safeRelative('../etc/passwd'), undefined)
  assert.equal(safeRelative('a/../../b'), undefined)
  assert.equal(safeRelative('/etc/passwd'), undefined)
  assert.equal(safeRelative('C:/x'), undefined)
  assert.equal(safeRelative('a\0b'), undefined)
  assert.equal(safeRelative('pkg\\index.js'), 'pkg/index.js')
  assert.equal(safeRelative('a/./b'), 'a/b')
})

test('inspectArchive 要求 dsh.bundle.patch 且补丁文件存在', () => {
  const manifest = { name: 'p', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }
  const good = [
    { path: 'package.json', data: Buffer.from(JSON.stringify(manifest)) },
    { path: 'cordis.patch.yml', data: Buffer.from('x') },
  ]
  const fact = inspectArchive(good)
  assert.equal(fact.name, 'p')
  assert.equal(fact.dir, '')
  assert.throws(() => inspectArchive([{ path: 'package.json', data: Buffer.from('{"name":"p"}') }]), /dsh\.bundle\.patch/)
})

test('materialize 幂等：同一内容复用同一目录，不堆积时间戳目录', async () => {
  freshStore()
  const entries = [
    { path: 'pkg/package.json', data: Buffer.from('{"name":"x"}') },
    { path: 'pkg/index.js', data: Buffer.from('console.log(1)') },
  ]
  const t1 = await materialize(entries, 'pkg')
  const t2 = await materialize(entries, 'pkg')
  assert.equal(t1, t2, '同一内容应返回同一目录')
  assert.ok(existsSync(join(t1, 'package.json')))
  assert.ok(existsSync(join(t1, 'index.js')))
  const kids = readdirSync(storeRoot())
  assert.equal(kids.length, 1, '只应有一个内容地址目录')
  assert.ok(!kids.some((k) => k.includes('.tmp-')), '不应残留临时目录')
})

test('materialize 不同内容落到不同目录', async () => {
  freshStore()
  const a = await materialize([{ path: 'pkg/package.json', data: Buffer.from('{"name":"a"}') }], 'pkg')
  const b = await materialize([{ path: 'pkg/package.json', data: Buffer.from('{"name":"b"}') }], 'pkg')
  assert.notEqual(a, b)
  assert.equal(readdirSync(storeRoot()).length, 2)
})

test('materialize 失败清理：写盘中途出错不留半截目录/临时目录', async () => {
  freshStore()
  // 'a' 是文件，随后 'a/b' 需要在文件 a 下建目录 → 必然失败。
  const bad = [
    { path: 'a', data: Buffer.from('x') },
    { path: 'a/b', data: Buffer.from('y') },
  ]
  await assert.rejects(materialize(bad, ''))
  const kids = existsSync(storeRoot()) ? readdirSync(storeRoot()) : []
  assert.deepEqual(kids, [], '失败后不应留下任何目录或 .tmp 垃圾')
})

test('正常小压缩包不被上限误伤（stored + deflate）', () => {
  const stored = makeZip('hello.txt', 0, Buffer.from('hi'), 2)
  const e1 = unpack(stored, 'x.zip')
  assert.equal(e1.length, 1)
  assert.equal(e1[0].data.toString(), 'hi')

  const deflated = makeZip('hello.txt', 8, deflateRawSync(Buffer.from('hi')), 2)
  const e2 = unpack(deflated, 'x.zip')
  assert.equal(e2[0].data.toString(), 'hi')
})

test('解压炸弹被硬上限拦截（zip deflate 与 gzip 均抛错）', () => {
  const MAX = 128 * 1024 * 1024
  const big = Buffer.alloc(MAX + 1) // 全零，压缩后极小，解压后超 128MB 上限
  const zip = makeZip('big.bin', 8, deflateRawSync(big), MAX + 1)
  assert.throws(() => unpack(zip, 'bomb.zip'))
  const gz = gzipSync(big)
  assert.throws(() => unpack(gz, 'bomb.tgz'))
})
