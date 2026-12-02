/**
 * 测试用的压缩包夹具：在内存里拼出 zip / tar / tgz，不依赖任何打包工具，
 * 也不往仓库里塞二进制样本。解包器支持什么形状，这里就能造出什么形状。
 */
import { deflateRawSync, gzipSync } from 'node:zlib'

const utf8 = (value) => Buffer.from(value, 'utf8')

/**
 * 拼一个 zip。
 *
 * @param {{path: string, data?: Buffer|string}[]} entries 目录条目用 path 以 `/` 结尾表示
 * @param {{method?: 0|8}} [options] 0 = store，8 = deflate
 * @returns {Buffer}
 */
export function makeZip(entries, options = {}) {
  const method = options.method ?? 0
  const locals = []
  const centrals = []
  let offset = 0

  for (const entry of entries) {
    const name = utf8(entry.path)
    const isDir = entry.path.endsWith('/')
    const data = isDir ? Buffer.alloc(0) : (Buffer.isBuffer(entry.data) ? entry.data : utf8(entry.data ?? ''))
    const payload = !isDir && method === 8 ? deflateRawSync(data) : data

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(isDir ? 0 : method, 8)
    local.writeUInt32LE(0, 14) // crc32：解包器不校验
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(isDir ? 0 : method, 10)
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(isDir ? 0x10 : 0, 38)
    central.writeUInt32LE(offset, 42)

    locals.push(local, name, payload)
    centrals.push(central, name)
    offset += 30 + name.length + payload.length
  }

  const directory = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(directory.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...locals, directory, eocd])
}

function tarHeader(name, size, type) {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'binary')
  header.write('0000000\0', 108, 8, 'binary')
  header.write('0000000\0', 116, 8, 'binary')
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'binary')
  header.write('00000000000\0', 136, 12, 'binary')
  header.write('        ', 148, 8, 'binary') // 校验和字段先按空格算
  header.write(type, 156, 1, 'binary')
  header.write('ustar\0', 257, 6, 'binary')
  header.write('00', 263, 2, 'binary')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'binary')
  return header
}

/**
 * 拼一个 tar。
 *
 * @param {{path: string, data?: Buffer|string, type?: '0'|'5'}[]} entries
 * @returns {Buffer}
 */
export function makeTar(entries) {
  const parts = []
  for (const entry of entries) {
    const isDir = entry.type === '5' || entry.path.endsWith('/')
    const data = isDir ? Buffer.alloc(0) : (Buffer.isBuffer(entry.data) ? entry.data : utf8(entry.data ?? ''))
    parts.push(tarHeader(entry.path, data.length, isDir ? '5' : (entry.type ?? '0')))
    if (data.length > 0) {
      parts.push(data)
      const padding = (512 - (data.length % 512)) % 512
      if (padding > 0) parts.push(Buffer.alloc(padding))
    }
  }
  parts.push(Buffer.alloc(1024)) // 两个全零块收尾
  return Buffer.concat(parts)
}

/** tar.gz。 */
export function makeTgz(entries) {
  return gzipSync(makeTar(entries))
}

/**
 * 造一个最小可安装的 DSH 插件包。
 *
 * @param {object} [options]
 * @param {string} [options.dir] 包在压缩包里的目录（空字符串 = 根目录）
 * @param {string} [options.name] package.json 的 name
 * @param {string} [options.version]
 * @param {boolean} [options.bundle] 是否声明 dsh.bundle.patch
 * @param {boolean} [options.includePatch] 是否真的带上补丁文件
 * @param {string} [options.patch] dsh.bundle.patch 的取值
 * @returns {{path: string, data: Buffer}[]}
 */
export function pluginEntries(options = {}) {
  const dir = options.dir ?? ''
  const name = options.name ?? '@capyclaw/example'
  const version = options.version ?? '0.0.1'
  const patch = options.patch ?? './cordis.patch.yml'
  const withBundle = options.bundle ?? true
  const includePatch = options.includePatch ?? true

  const prefix = dir === '' ? '' : `${dir}/`
  const manifest = {
    name,
    version,
    description: '夹具插件',
    type: 'module',
    main: './index.js',
    ...(withBundle ? { dsh: { bundle: { patch }, category: 'tool', platform: 'both' } } : {}),
  }

  const entries = [
    { path: `${prefix}package.json`, data: JSON.stringify(manifest, null, 2) },
    { path: `${prefix}index.js`, data: 'export function apply() {}\n' },
  ]
  if (includePatch && patch !== './README.md') {
    const relative = patch.replace(/^\.\//, '')
    entries.push({ path: `${prefix}${relative}`, data: "- insert:\n    - id: example\n      name: '@capyclaw/example'\n" })
  }
  return entries
}
