/**
 * 激活失败诊断日志的有界写入（防 activate-error.log 无界增长）。
 *
 * 旧实现直接 fs.appendFileSync 追加完整栈，长期反复激活失败会让日志无限膨胀。
 * 这里改为「读尾部 + 追加 + 超限裁剪 + 整体重写」：
 *   - 行数硬上限 ACTIVATE_LOG_MAX_LINES（200）：每次追加只保留最近 200 行；
 *   - 字节硬上限 ACTIVATE_LOG_MAX_BYTES（256KB）：仍超则按字节取尾部并丢掉
 *     首条不完整行，保证不截断出半行乱码。
 * 只读取文件尾部 maxBytes 字节，内存占用有界；失败信息（最近若干条栈）始终可诊断。
 *
 * 本模块不依赖构建期才生成的 ./shared/*，可被 src 直接 import 做回归测试。
 */
import fs from 'node:fs'

export const ACTIVATE_LOG_MAX_BYTES = 256 * 1024
export const ACTIVATE_LOG_MAX_LINES = 200

/** 只读文件尾部 maxBytes 字节；若从中间读起则丢掉首条不完整行。读失败返回空串。 */
function readTail(filePath, maxBytes) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const len = size - start
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, start)
    let text = buf.toString('utf8')
    if (start > 0) {
      const i = text.indexOf('\n')
      text = i >= 0 ? text.slice(i + 1) : ''
    }
    return text
  } catch {
    return ''
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* 忽略 */ } }
  }
}

/**
 * 向 filePath 有界追加一条 entry（自动补尾换行）。超限按行/按字节裁剪后整体重写。
 * @param {string} filePath 目标日志文件绝对路径
 * @param {string} entry 要追加的一条诊断文本（通常含时间戳与错误栈）
 * @param {{maxBytes?:number, maxLines?:number}} [opts] 覆盖默认上限
 */
export function appendBoundedLog(filePath, entry, opts = {}) {
  const maxBytes = opts.maxBytes ?? ACTIVATE_LOG_MAX_BYTES
  const maxLines = opts.maxLines ?? ACTIVATE_LOG_MAX_LINES
  const line = String(entry)
  const text = line.endsWith('\n') ? line : `${line}\n`
  let combined = readTail(filePath, maxBytes) + text
  /* 行数硬上限：每次追加都只保留最近 maxLines 行（最新一条必在末尾）。 */
  const lines = combined.split('\n').filter((l) => l.length > 0)
  if (lines.length > maxLines) combined = `${lines.slice(-maxLines).join('\n')}\n`
  /* 字节硬上限：仍超则按字节取尾部并丢首条不完整行，避免截出半行乱码。 */
  if (Buffer.byteLength(combined, 'utf8') > maxBytes) {
    let tail = Buffer.from(combined, 'utf8').subarray(-maxBytes).toString('utf8')
    const i = tail.indexOf('\n')
    tail = i >= 0 ? tail.slice(i + 1) : tail
    /* 极端：单条 entry 本身就超过 maxBytes，按字节裁剪可能整条丢空——
       兜底保留 entry 尾部，确保最新失败信息不丢。 */
    combined = tail.length > 0 ? tail : text.slice(-maxBytes)
  }
  fs.writeFileSync(filePath, combined)
}