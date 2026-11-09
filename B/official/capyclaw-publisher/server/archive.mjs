/**
 * 压缩包处理：把拖进来的 .zip / .tgz / .tar.gz 读成条目表，再落到本机 staging 目录。
 *
 * 纯函数层：不碰 HTTP、不碰 Cordis。拖拽上传的字节只有在这里被解释，
 * 发布引擎（drop.mjs）只看见「一个已经解开的普通目录」。
 *
 * 与 @capyclaw/plugin-drop 的 archive.js 同源（同一套手写 zip/tar 解析），
 * 差别只有两处：storeRoot 换成 publisher 自己的 staging 区；检查包时不再要求
 * dsh.bundle.patch（发布闸会给出更具体的错误），只要求 name + version。
 */
import path from 'node:path'
import os from 'node:os'
import { mkdir, writeFile } from 'node:fs/promises'
import { gunzipSync, inflateRawSync } from 'node:zlib'

const MAX_DEPTH = 3

/** 读 .zip / .tgz / .tar.gz（或裸 .tar）为一个扁平条目表。 */
export function unpack(buffer, filename) {
  if (buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) return untar(gunzipSync(buffer))
  if (buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) {
    return unzip(buffer)
  }
  if (/\.tar$/i.test(filename)) return untar(buffer)
  throw new Error('无法识别的压缩格式，请用 .zip、.tgz 或 .tar.gz。')
}

function untar(buffer) {
  const entries = []
  let offset = 0
  let pendingPath = null

  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break

    const name = readCString(header, 0, 100)
    const prefix = readCString(header, 345, 155)
    const size = readOctal(header, 124, 12)
    const type = String.fromCharCode(header[156] || 0x30)
    const dataStart = offset + 512
    const data = buffer.subarray(dataStart, Math.min(dataStart + size, buffer.length))
    offset = dataStart + Math.ceil(size / 512) * 512

    if (type === 'x') {
      const pax = parsePax(data)
      if (pax.path) pendingPath = pax.path
      continue
    }
    if (type === 'g') continue
    if (type === 'L') {
      pendingPath = readCString(data, 0, data.length)
      continue
    }

    const entryPath = pendingPath || (prefix ? `${prefix}/${name}` : name)
    pendingPath = null
    if (!entryPath) continue

    if (type === '5' || entryPath.endsWith('/')) {
      entries.push({ path: entryPath, dir: true })
      continue
    }
    if (type === '0' || type === '7') entries.push({ path: entryPath, data: Buffer.from(data) })
  }
  return entries
}

function parsePax(data) {
  const result = {}
  let cursor = 0
  while (cursor < data.length) {
    const space = data.indexOf(0x20, cursor)
    if (space < 0) break
    const length = Number.parseInt(data.subarray(cursor, space).toString('utf8'), 10)
    if (!Number.isFinite(length) || length <= 0) break
    const record = data.subarray(space + 1, cursor + length - 1).toString('utf8')
    const equals = record.indexOf('=')
    if (equals > 0) result[record.slice(0, equals)] = record.slice(equals + 1)
    cursor += length
  }
  return result
}

function unzip(buffer) {
  const eocd = findEndOfCentralDirectory(buffer)
  if (eocd < 0) throw new Error('ZIP 结构损坏：找不到目录结尾。')

  const count = buffer.readUInt16LE(eocd + 10)
  const directoryOffset = buffer.readUInt32LE(eocd + 16)
  const entries = []
  let cursor = directoryOffset

  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) break
    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength

    if (!name) continue
    if (name.endsWith('/')) {
      entries.push({ path: name, dir: true })
      continue
    }
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP 结构损坏：本地文件头无效。')
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const raw = buffer.subarray(dataStart, Math.min(dataStart + compressedSize, buffer.length))

    let data
    if (method === 0) data = Buffer.from(raw)
    else if (method === 8) data = inflateRawSync(raw)
    else throw new Error(`不支持的 ZIP 压缩方式（method ${method}）。`)

    entries.push({ path: name, data })
  }
  return entries
}

function findEndOfCentralDirectory(buffer) {
  const minimum = Math.max(0, buffer.length - 0xffff - 22)
  for (let cursor = buffer.length - 22; cursor >= minimum; cursor -= 1) {
    if (buffer.readUInt32LE(cursor) === 0x06054b50) return cursor
  }
  return -1
}

function readCString(buffer, start, length) {
  const slice = buffer.subarray(start, Math.min(start + length, buffer.length))
  const end = slice.indexOf(0)
  return (end < 0 ? slice : slice.subarray(0, end)).toString('utf8').trim()
}

function readOctal(buffer, start, length) {
  const value = Number.parseInt(readCString(buffer, start, length), 8)
  return Number.isFinite(value) && value > 0 ? value : 0
}

// ---------------------------------------------------------------------------
// 包发现与落地
// ---------------------------------------------------------------------------

/** 归一化压缩包内路径；绝对路径、盘符、NUL、`..` 一律丢弃。 */
export function safeRelative(entryPath) {
  const normalized = entryPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normalized || normalized.includes('\0') || /^[a-zA-Z]:/.test(normalized)) return undefined
  const parts = normalized.split('/').filter((part) => part.length > 0 && part !== '.')
  if (parts.length === 0 || parts.includes('..')) return undefined
  return parts.join('/')
}

function indexEntries(entries) {
  const files = new Map()
  for (const entry of entries) {
    const relative = safeRelative(entry.path)
    if (!relative) continue
    files.set(relative, entry)
  }
  return files
}

/**
 * 找到包根：最浅的、带 name 的 package.json；优先声明了 dsh.bundle 的那一个。
 * （发布闸会检查 dsh.bundle.patch 是否存在，所以这里不做硬性要求。）
 */
export function inspectArchive(entries) {
  const files = indexEntries(entries)
  const candidates = []

  for (const [key, entry] of files) {
    if (entry.dir || !key.endsWith('package.json')) continue
    const parts = key.split('/')
    const depth = parts.length - 1
    if (depth > MAX_DEPTH) continue
    let manifest
    try {
      manifest = JSON.parse(entry.data.toString('utf8'))
    } catch {
      continue
    }
    if (!manifest || typeof manifest !== 'object' || typeof manifest.name !== 'string') continue
    candidates.push({ dir: parts.slice(0, -1).join('/'), depth, manifest })
  }

  if (candidates.length === 0) {
    throw new Error('压缩包里没有找到带 name 的 package.json，请把包目录本身压缩后再拖进来。')
  }
  candidates.sort((left, right) => left.depth - right.depth)
  const root = candidates.find((candidate) => candidate.manifest.dsh && candidate.manifest.dsh.bundle) || candidates[0]
  const manifest = root.manifest
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) {
    throw new Error(`${manifest.name} 的 package.json 缺少 version，无法比较 npm 上的版本。`)
  }

  return { dir: root.dir, manifest, name: manifest.name, version: manifest.version }
}

/** staging 根目录：每次拖拽都解到独立子目录，发布成功后由调用方回收。 */
export function storeRoot() {
  const base = process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
  return path.join(base, 'capyclaw-publisher', 'drop')
}

/**
 * 新建一个 staging 目录。时间戳之外再挂随机后缀：两个请求落在同一毫秒时
 * 不会写进同一个目录（否则后到的包会污染前一个包的文件清单）。
 */
async function createStageDir() {
  await mkdir(storeRoot(), { recursive: true })
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const suffix = Math.random().toString(36).slice(2, 8)
    const candidate = path.join(storeRoot(), `${stamp}-${suffix}`)
    try {
      await mkdir(candidate)
      return candidate
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }
  throw new Error(`无法在 ${storeRoot()} 下创建临时目录，请检查磁盘权限。`)
}

/** 把条目表写到 staging 下的一个新目录，返回包目录的绝对路径。 */
export async function materialize(entries, packageDir) {
  const base = await createStageDir()

  for (const entry of entries) {
    const relative = safeRelative(entry.path)
    if (!relative) continue
    const target = path.join(base, ...relative.split('/'))
    if (!isInside(base, target)) continue
    if (entry.dir) {
      await mkdir(target, { recursive: true })
      continue
    }
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, entry.data)
  }

  const target = packageDir ? path.join(base, ...packageDir.split('/')) : base
  await mkdir(target, { recursive: true })
  return target
}

function isInside(parent, target) {
  const relative = path.relative(parent, target)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}
