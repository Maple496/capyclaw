/** 图片域：字节嗅探 / 尺寸解析 / 聊天附件定位（实际落盘由 assets 端口负责）。 */
import fs from 'node:fs'
import path from 'node:path'

export function imageMime(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
  if (buf.slice(0, 3).toString('ascii') === 'GIF') return 'image/gif'
  if (buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  /* ISO BMFF 家族：ftyp 盒的品牌决定 AVIF / HEIF。有些 CDN 无视 Accept 直接回 AVIF，
   * 认出来比「不是可用的图片」有用——Chromium 渲染得出来。 */
  if (buf.length > 12 && buf.slice(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.slice(8, 12).toString('ascii')
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
    if (brand.startsWith('hei') || brand === 'mif1' || brand === 'msf1') return 'image/heic'
  }
  return null
}

export function imageSize(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf.length > 24) {
    return [buf.readUInt32BE(16), buf.readUInt32BE(20)]
  }
  if (buf.slice(0, 3).toString('ascii') === 'GIF' && buf.length > 10) {
    return [buf.readUInt16LE(6), buf.readUInt16LE(8)]
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 8 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue }
      const m = buf[i + 1]
      i += 2
      if (m === 0xd8 || m === 0xd9 || m === 0x01) continue
      const len = buf.readUInt16BE(i)
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(m)) {
        return [buf.readUInt16BE(i + 5), buf.readUInt16BE(i + 3)]
      }
      i += len
    }
  }
  /* WebP：三个变体的画布尺寸藏在不同位置，但都能在前 40 字节解出来。 */
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP' && buf.length >= 30) {
    const kind = buf.slice(12, 16).toString('ascii')
    if (kind === 'VP8 ' && buf.length > 30) {
      return [buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff]
    }
    if (kind === 'VP8L' && buf.length > 25) {
      const bits = buf.readUInt32LE(21)
      return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1]
    }
    if (kind === 'VP8X') {
      const w = 1 + (buf.readUIntLE(24, 3)), h = 1 + (buf.readUIntLE(27, 3))
      return [w, h]
    }
  }
  /* AVIF/HEIC：ISOBMFF 里第一个 ispe 盒带画布尺寸；只扫前若干 KB，够用。 */
  const ispe = buf.indexOf(Buffer.from('ispe', 'ascii'))
  if (ispe > 0 && ispe + 16 <= buf.length) {
    const w = buf.readUInt32BE(ispe + 8)
    const h = buf.readUInt32BE(ispe + 12)
    if (w > 0 && h > 0 && w < 100000 && h < 100000) return [w, h]
  }
  return null
}

export function resolveAttachmentFile(id) {
  const hex = String(id || '').replace(/^sha256:/i, '')
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('attachment_id 必须是 sha256:<64位hex>')
  const roots = []
  if (process.env.DSH_HOME) roots.push(path.join(process.env.DSH_HOME, 'attachments', 'v1', 'objects'))
  if (process.env.DSH_ATTACHMENTS_DIR) roots.push(process.env.DSH_ATTACHMENTS_DIR)
  if (process.env.USERPROFILE) roots.push(path.join(process.env.USERPROFILE, '.dsh', 'attachments', 'v1', 'objects'))
  for (const root of roots) {
    const p = path.join(root, hex.slice(0, 2), hex)
    if (fs.existsSync(p)) return p
  }
  throw new Error('找不到聊天附件：' + id + '（请在聊天里重新粘贴图片）')
}
