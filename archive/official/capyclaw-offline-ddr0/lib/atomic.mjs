/**
 * 统一原子写工具（STANDARD v2 V2-2/V2-3 的插件侧落地）。
 *
 * 语义：tmp + fsync + rename + 目录 fsync。
 * - 读者永远看到「完整的旧文件」或「完整的新文件」，不会看到半截。
 * - 失败一律向上抛（调用方决定回退/报错），绝不静默吞掉。
 * - tmp 名含 pid+时间+随机段：多进程并发写同一目标互不覆盖临时文件。
 */
import fs from 'node:fs'
import path from 'node:path'

export function writeFileAtomic(file, data, { encoding = 'utf8', mode } = {}) {
  const dir = path.dirname(file)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const fd = fs.openSync(tmp, 'w', mode)
  try {
    fs.writeFileSync(fd, data, encoding)
    fs.fsyncSync(fd)
  } catch (error) {
    try { fs.closeSync(fd) } catch { /* ignore */ }
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw error
  }
  try { fs.closeSync(fd) } catch { /* ignore */ }
  try {
    fs.renameSync(tmp, file)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw error
  }
  // 目录 fsync 让 rename 本身落盘（POSIX 语义）；Windows 不支持目录句柄 fsync，忽略。
  try {
    const dfd = fs.openSync(dir, 'r')
    try { fs.fsyncSync(dfd) } finally { fs.closeSync(dfd) }
  } catch { /* ignore */ }
}

export function writeJsonAtomic(file, value, options) {
  writeFileAtomic(file, JSON.stringify(value, null, 2), options)
}