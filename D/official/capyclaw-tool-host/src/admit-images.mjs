/**
 * 工具结果图像准入 —— DSH 原生工具面专用。
 *
 * 背景（2026-11-22 会话中断根因）：DSH 的 ImageBlock 契约要求
 * `{ type:'image', attachment: ImageAttachmentRef }`（见 @deepseek-ai/dsh-llm
 * types.ts）。但部分工作台工具（rsp_screen / browser_screenshot 等）为了「图片直接
 * 回给模型」返回了 MCP wire 形态的裸 base64 块 `{ type:'image', data, mimeType }`。
 * 原生面 `dsh-tools/batch.ts` 把 result.content 原样写进 session 日志、不做形状校验，
 * 于是坏块永久留在历史里；下一步构建请求时序列化器读 `block.attachment.attachmentId`
 * 抛 TypeError（deepseek 侧包成 TRANSPORT，qwen4 侧冒泡成 UNKNOWN），该会话此后每一轮
 * 都在发出前崩掉。
 *
 * 官方工具（read_image / mcp-client / office）都是自己先 `attachments.saveImage`
 * 再回 attachment ref。这里在注册层补上同一道准入：把裸 base64 图像块持久化成
 * attachment ref 再交给 DSH，一处修复覆盖所有 capyclaw 原生工具。
 *
 * 注意：只用于原生面（registerWithDsh）。MCP 面（createMcpHandler/dispatcher）必须
 * 保留 `{data,mimeType}` wire 形态——那是 MCP 协议本身，由 dsh-mcp-client 负责落盘。
 */

/** 是否是一个尚未准入的裸 base64 图像块（缺 attachment、带 string data）。 */
function isRawImageBlock(block) {
  return !!block && block.type === 'image' && !block.attachment && typeof block.data === 'string'
}

/**
 * 从执行上下文 / 注册上下文解析 attachments 服务。
 * agent 的会话级 ctx 与 read_image 用的是同一棵上下文树，attachments 必在其上；
 * 注册 ctx 作为兜底。cordis 未 inject 时 get 可能抛错，逐一吞掉换下一个候选。
 * @returns {object|null} 带 saveImage 的 AttachmentStore，或 null。
 */
export function resolveAttachments(exec, ctx) {
  for (const candidate of [exec?.agent?.ctx, ctx]) {
    if (!candidate) continue
    try {
      const viaGet = typeof candidate.get === 'function' ? candidate.get('attachments') : undefined
      const service = viaGet ?? candidate.attachments ?? candidate.reflect?.get?.('attachments')
      if (service && typeof service.saveImage === 'function') return service
    } catch { /* 该上下文取不到，换下一个候选 */ }
  }
  return null
}

/**
 * 把工具结果 content 里的裸 base64 图像块准入为持久 attachment ref。
 * 非图像块、已带 attachment 的图像块原样保留；无图像块时零开销直接返回原数组。
 *
 * 降级原则：宁可丢图也不毒化会话——attachments 缺席或 saveImage 失败时，把该图像块
 * 换成一条说明性 text 块（工具通常另有一条带落盘路径的 text 块，信息不丢）。
 *
 * @param {Array} content 归一化后的 MCP content 块数组。
 * @param {object|null} attachments AttachmentStore（resolveAttachments 的结果）。
 * @param {{ name?: string }} [opts] 可选显示名（写入 ref.name，绝不解释为路径）。
 * @returns {Promise<Array>} 准入后的 content 块数组。
 */
export async function admitToolResultImages(content, attachments, { name } = {}) {
  if (!Array.isArray(content)) return content
  if (!content.some(isRawImageBlock)) return content

  const out = []
  for (const block of content) {
    if (!isRawImageBlock(block)) { out.push(block); continue }

    const mediaType = block.mediaType || block.mimeType || 'image/png'
    if (!attachments) {
      out.push({ type: 'text', text: `[image omitted: no attachment service mounted; ${mediaType}]` })
      continue
    }
    try {
      const data = Buffer.from(block.data, 'base64')
      const ref = await attachments.saveImage({ data, mediaType, ...(name ? { name } : {}) })
      out.push({ type: 'image', attachment: ref })
    } catch (error) {
      const code = error?.code || error?.name || 'ERROR'
      const message = String(error?.message || error)
      out.push({ type: 'text', text: `[image omitted: attachment save failed (${code}): ${message}]` })
    }
  }
  return out
}
