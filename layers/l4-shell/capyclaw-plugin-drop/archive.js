/**
 * Archive handling for the "drop to install" bundle.
 *
 * Pure unpacking and package discovery: no HTTP, no Cordis. `unpack` reads the three formats a
 * zip/compressed folder can arrive in, `inspectArchive` finds the DSH plugin root inside the
 * entry list, and `materialize` writes that tree under one persistent local folder whose path
 * the Plugin Manager installer accepts as a `link:` spec.
 */
import path from 'node:path'
import os from 'node:os'
import { existsSync } from 'node:fs'
import { mkdir, writeFile, rename, rm } from 'node:fs/promises'
import { gunzipSync, inflateRawSync } from 'node:zlib'
import { createHash } from 'node:crypto'

const MAX_DEPTH = 3
// 解压炸弹防护：32MB 的压缩包可能解出 GB 级内容。给解压总量与条目数设硬上限，
// 超限即抛错（prepare 会归一成 unpack-failed），而不是把宿主内存吃光。
const MAX_UNPACKED_BYTES = 128 * 1024 * 1024
const MAX_ENTRIES = 4096
const tooManyEntries = () => new Error(`压缩包里的文件太多，超出 ${MAX_ENTRIES} 的上限。`)
const tooLarge = () => new Error(`压缩包解压后超过 ${Math.round(MAX_UNPACKED_BYTES / 1024 / 1024)} MB 上限。`)

/** Read a .zip, .tgz, .tar.gz (or bare .tar) buffer into a flat entry list. */
export function unpack(buffer, filename) {
  if (buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    return untar(gunzipSync(buffer, { maxOutputLength: MAX_UNPACKED_BYTES }))
  }
  if (buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) {
    return unzip(buffer)
  }
  if (/\.tar$/i.test(filename)) return untar(buffer)
  throw new Error('无法识别的压缩格式，请使用 .zip、.tgz 或 .tar.gz。')
}

function untar(buffer) {
  const entries = []
  let offset = 0
  let pendingPath = null

  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    if (entries.length >= MAX_ENTRIES) throw tooManyEntries()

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
  let total = 0

  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) break
    if (entries.length >= MAX_ENTRIES) throw tooManyEntries()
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
    if (method === 0) {
      if (total + raw.length > MAX_UNPACKED_BYTES) throw tooLarge()
      data = Buffer.from(raw)
      total += raw.length
    } else if (method === 8) {
      // maxOutputLength 让 zlib 在超出剩余额度时立刻抛错，而不是先解出巨量数据。
      data = inflateRawSync(raw, { maxOutputLength: MAX_UNPACKED_BYTES - total })
      total += data.length
    } else throw new Error(`不支持的 ZIP 压缩方式（method ${method}）。`)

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
// package discovery
// ---------------------------------------------------------------------------

/**
 * Normalize an archive path to a POSIX relative path, or drop it.
 *
 * Absolute entries (`/etc/x`, `\\server\share`, `C:/x`) are dropped rather than flattened: a
 * plugin archive never needs them, and keeping them would let a malformed zip scatter files
 * next to the package folder instead of inside it.
 */
export function safeRelative(entryPath) {
  const normalized = entryPath.replace(/\\/g, '/')
  const absolute = normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)
  if (!normalized || normalized.includes('\0') || absolute) return undefined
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
 * Find the DSH plugin root: the shallowest directory holding a package.json, preferring one
 * that declares `dsh.bundle`. Throws with an actionable message when there is none.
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
    throw new Error('压缩包里没有找到 package.json，请把插件包本身压缩后再拖进来。')
  }
  candidates.sort((left, right) => left.depth - right.depth)
  const root = candidates.find((candidate) => candidate.manifest.dsh && candidate.manifest.dsh.bundle) || candidates[0]
  const manifest = root.manifest

  const patch = manifest.dsh && manifest.dsh.bundle ? manifest.dsh.bundle.patch : undefined
  if (!patch) throw new Error('这个 package.json 没有声明 dsh.bundle.patch，不是可安装的 DSH 插件包。')
  const patchRelative = safeRelative(String(patch))
  if (!patchRelative) throw new Error('package.json 里的 dsh.bundle.patch 路径不合法。')
  const patchKey = root.dir ? `${root.dir}/${patchRelative}` : patchRelative
  if (!files.has(patchKey)) throw new Error(`插件包缺少补丁文件 ${patch}。`)

  return {
    dir: root.dir,
    name: manifest.name,
    version: typeof manifest.version === 'string' ? manifest.version : '0.0.0',
    description: typeof manifest.description === 'string' ? manifest.description : '',
  }
}

/** Root folder that holds the unpacked plugin sources users install from. */
export function storeRoot() {
  const base = process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
  return path.join(base, 'dsh-drop-plugins')
}

/** Write the tree under one content-addressed folder and answer the plugin package directory inside it. */
export async function materialize(entries, packageDir) {
  const normalized = []
  for (const entry of entries) {
    const relative = safeRelative(entry.path)
    if (!relative) continue
    normalized.push({ relative, dir: !!entry.dir, data: entry.data })
  }
  normalized.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0))

  // 内容地址化：同一份压缩包永远落到同一个目录。修复前每次 prepare 都新建时间戳目录，
  // 只增不减、重复安装不幂等、同毫秒还会碰撞合并树。
  const hash = createHash('sha256')
  for (const e of normalized) {
    hash.update(e.relative)
    hash.update(e.dir ? '\0dir' : '\0file')
    if (!e.dir && e.data) hash.update(e.data)
  }
  const base = path.join(storeRoot(), hash.digest('hex'))
  const target = packageDir ? path.join(base, ...packageDir.split('/')) : base

  // 幂等复用：内容已落盘就直接返回，不再重复写盘。
  if (existsSync(base)) {
    await mkdir(target, { recursive: true })
    return target
  }

  // 先写临时目录，成功后原子 rename 成内容地址目录；任何失败都清掉临时目录，不留半截垃圾。
  const tmp = `${base}.tmp-${process.pid}-${Date.now()}`
  try {
    await mkdir(tmp, { recursive: true })
    for (const e of normalized) {
      const dest = path.join(tmp, ...e.relative.split('/'))
      if (!isInside(tmp, dest)) continue
      if (e.dir) {
        await mkdir(dest, { recursive: true })
        continue
      }
      await mkdir(path.dirname(dest), { recursive: true })
      await writeFile(dest, e.data)
    }
    if (packageDir) await mkdir(path.join(tmp, ...packageDir.split('/')), { recursive: true })
    try {
      await rename(tmp, base)
    } catch (err) {
      // 并发：另一进程已抢先落盘同一内容 → 复用它的成果，清掉自己的临时目录。
      if (existsSync(base)) {
        await rm(tmp, { recursive: true, force: true })
        await mkdir(target, { recursive: true })
        return target
      }
      throw err
    }
    return target
  } catch (err) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}

function isInside(parent, target) {
  const relative = path.relative(parent, target)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}
