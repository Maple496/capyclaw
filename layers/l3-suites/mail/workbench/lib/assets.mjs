/**
 * 附件资产桥：把邮件附件接进 @capyclaw/file-center 的 fileCenter 服务。
 *
 * 为什么要有这一层：附件只落 os.tmpdir() 时拿不到 @file/<id>，既不能被
 * ppt_image / browser_upload / office_* 直接吃，跨会话还会被 tmp 清理掉。
 * 对齐文件中心之后，一次下载就变成可引用资产，邮件、幻灯片、浏览器共用同一份字节。
 *
 * 依赖是可选的：fileCenter 缺席（没装 file-center，或它比 mail 晚就绪）时一律降级为
 * 「只落盘、只回本机路径」——按 file-center 的约定，消费者缺席时不得自己再造一套
 * 目录标准（layers/l3-suites/capyclaw/file-center/lib/host.mjs 的注释）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { materializeRefs, FILE_REF_PREFIX as BASE_FILE_REF_PREFIX, isFileRef as isBaseFileRef } from '@capyclaw/foundation/files'

/* 引用识别只有一份实现（基石层）；这里保留同名的再导出，是因为邮件这一侧的
 * 附件语义（哪个字段是路径、失败要不要整批中断）由本模块负责。 */
export const FILE_REF_PREFIX = BASE_FILE_REF_PREFIX

export function isFileRef(value) {
  return isBaseFileRef(value)
}

/**
 * cordis 只保证注入的服务先就绪；fileCenter 是可选依赖，取服务必须每次现取，
 * 不能在 apply 时缓存 null（否则 file-center 后加载就永远用不上）。
 */
export function resolveFileCenter(getter) {
  if (typeof getter !== 'function') return null
  try {
    const service = getter()
    return service && typeof service.put === 'function' ? service : null
  } catch {
    return null
  }
}

/**
 * 把已落盘的附件登记进文件中心。返回的附件清单保留 Himalaya 原字段（id/filename/mime/
 * size/path），额外补 ref/fileId/sha256；单条失败只记 refError，不影响其它条目与落盘结果。
 *
 * 幂等：同一 (sha256, name, scope) 重复登记由文件中心返回已有条目，不会产生重复项。
 *
 * @param {object|null} fileCenter fileCenter 服务（可为 null）
 * @param {Array<object>} attachments himalaya.download 返回的附件条目
 * @param {{ producer?:string, messageId?:string|null }} [options]
 */
export async function ingestAttachments(fileCenter, attachments, { producer = 'mail-workbench', messageId = null } = {}) {
  const list = Array.isArray(attachments) ? attachments : []
  if (!fileCenter) return { available: false, attachments: list, stored: 0, failed: 0 }
  let stored = 0
  let failed = 0
  const out = []
  for (const item of list) {
    const next = { ...item }
    try {
      if (!next.path || !existsSync(next.path)) throw new Error('附件未落盘，无法登记')
      const entry = await fileCenter.put(readFileSync(next.path), {
        name: next.filename || `attachment-${next.id ?? out.length + 1}`,
        mime: next.mime || 'application/octet-stream',
        producer,
        tags: ['mail', 'attachment'],
        meta: messageId ? { messageId: String(messageId) } : undefined,
      })
      next.ref = entry.ref
      next.fileId = entry.fileId
      next.sha256 = entry.sha256
      stored += 1
    } catch (error) {
      next.refError = error?.message || String(error)
      failed += 1
    }
    out.push(next)
  }
  return { available: true, attachments: out, stored, failed }
}

/**
 * 发送侧：附件既可以是本机绝对路径，也可以是文件中心的 @file/<id>。
 * himalaya 只认路径，@file 引用交给文件中心物化（复用同目录已存在的副本）。
 *
 * 换路径这一步走基石层的唯一适配器（@capyclaw/foundation/files）：prefix 识别、
 * materialize 调用、缺席判定都在那里。本函数只做一件事——把「文件中心不可用」
 * 翻译成邮件工具面的 bad_input。
 *
 * 显式报错而不是静默跳过：用户以为带上了附件、实际没带，是最坏的结果。
 */
export async function resolveAttachmentPaths(fileCenter, attachments) {
  try {
    const { paths } = await materializeRefs(fileCenter, attachments)
    return paths
  } catch (error) {
    if (error?.code === 'FILE_CENTER_MISSING') {
      throw Object.assign(new Error(error.message), { code: 'bad_input', hint: '先启用 file-center，或改为传本机绝对路径' })
    }
    throw error
  }
}