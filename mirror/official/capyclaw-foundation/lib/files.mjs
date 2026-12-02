/**
 * 字节交接的唯一适配器：把「文件中心引用」换成本机路径。
 *
 * 为什么这必须住在基石层：
 *   跨插件交接字节的唯一通道是 file-center 的 `@file/<id>`（见 lib/host/contract.mjs 的
 *   `os.files`）。但真正吃字节的下游（SMTP 客户端、编辑器导入、上传控件、外部脚本）大多
 *   **只认本机路径**。于是每个套件都会顺手写一句「看到 @file/ 就 materialize 一下」——
 *   2026-11-27 普查时这份逻辑已经在 mail 的附件桥和 unkernel 的 linux_put 里各写了一遍，
 *   而且立刻漂移：一个只认 `@file/`、另一个还认 `@asset/`；一个报 bad_input、一个报
 *   file_center_missing；一个回 path、一个回 {path, ref}。第三个套件会写第三份。
 *
 * 所以这里按接口（os.files 的 materialize）定义一次，所有消费者只做两件事：
 *   1. 调 materializeRef / materializeRefs；
 *   2. 把归一化的错误码翻译成自己工具面的报错词汇（各套件对外错误码本来就不同，
 *      这是它们自己的契约，不是这份逻辑的一部分）。
 *
 * 本模块不 import file-center，也不假设它存在：`files` 是任意满足
 * `{ materialize(ref, {dir}) => {path, reused?, entry?} }` 的对象（sync/async 均可）。
 */

/** 文件中心签发的具名条目引用。 */
export const FILE_REF_PREFIX = '@file/'

/** 按内容寻址的引用（同一份字节只有一个地址）。 */
export const ASSET_REF_PREFIX = '@asset/'

/** 未就绪/未安装 file-center 时抛的错误码。调用方按需翻译成自己的对外错误码。 */
export const FILE_CENTER_MISSING = 'FILE_CENTER_MISSING'

const REF_PREFIXES = [FILE_REF_PREFIX, ASSET_REF_PREFIX]

/** 是不是「文件中心引用」（两种前缀都算）。 */
export function isFileRef(value) {
  return typeof value === 'string' && REF_PREFIXES.some((prefix) => value.startsWith(prefix))
}

/** 引用种类：'file' / 'asset' / null（不是引用）。 */
export function refKind(value) {
  if (typeof value !== 'string') return null
  if (value.startsWith(FILE_REF_PREFIX)) return 'file'
  if (value.startsWith(ASSET_REF_PREFIX)) return 'asset'
  return null
}

/** 服务形状探测：拿到的不一定是文件中心，也可能是个占位对象。 */
export function hasFileService(service) {
  return !!service && typeof service.materialize === 'function'
}

function missingFileCenter(ref) {
  return Object.assign(
    new Error(`${ref} 是文件中心引用，但 fileCenter 服务不可用（未启用 file-center 或尚未就绪）`),
    {
      code: FILE_CENTER_MISSING,
      ref,
      hint: '先启用 @capyclaw/file-center，或直接传本机绝对路径（不要传 @file 引用）。',
    },
  )
}

/**
 * 单个值 → 本机路径。
 *
 * 非引用（普通路径）原样穿过，`ref` 为 null——调用方据此判断「这次有没有用到文件中心」。
 * 引用则走 `files.materialize`；服务缺席时抛 FILE_CENTER_MISSING，绝不静默返回原字符串
 * （用户以为带上了附件、实际没带，是最坏的结果）。
 *
 * @param {{materialize:Function}|null} files os.files / resolveFiles() 的结果
 * @param {string} value 本机路径或 @file/@asset 引用
 * @param {{dir?:string}} [options] dir 透传给 materialize（交付物目录、导入目录）
 */
export async function materializeRef(files, value, { dir } = {}) {
  const raw = String(value ?? '').trim()
  if (!isFileRef(raw)) return { path: raw, ref: null, reused: false, entry: null }
  if (!hasFileService(files)) throw missingFileCenter(raw)
  const out = await files.materialize(raw, dir ? { dir } : undefined)
  if (!out || !out.path) {
    throw Object.assign(new Error(`文件中心没有为 ${raw} 返回可用路径`), { code: 'FILE_MATERIALIZE_FAILED', ref: raw })
  }
  return { path: out.path, ref: raw, reused: !!out.reused, entry: out.entry || null }
}

/**
 * 批量版本：附件清单、多文件导入这类「一串路径或引用」的场景。
 * 保持输入顺序，一条失败就整批失败（缺一个附件比错发一封邮件便宜）。
 */
export async function materializeRefs(files, list, options = {}) {
  const source = Array.isArray(list) ? list : []
  const items = []
  for (const value of source) items.push(await materializeRef(files, value, options))
  return { paths: items.map((item) => item.path), items, refs: items.map((item) => item.ref) }
}