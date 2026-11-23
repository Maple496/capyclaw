/**
 * checkpoint 列表投影：通用信封 + 套件声明（M5 / checkpoint 投影通用化）。
 *
 * 内核只产出形状无关的通用信封 {name, ts, createdAt, size, meta}
 * （work-store STANDARD V2-5：不解析 payload 内部业务形状）；
 * 会话协议字段（seq/appliedSeq/pending/title）在这里作为可选组合助手提供，
 * 业务形状（如 PPT 的 slides）由套件适配层显式声明 project(payload, base)
 * 并传给 backend——内核不硬编码任何套件名词。
 *
 * 旧 checkpoint 的 payload 原样保留（readCheckpoint 仍返回全量），
 * 套件 projector 负责兼容读取历史形状，无需迁移数据。
 */

/**
 * 会话协议字段（形状无关）：payload 里实际存在才附带，不造零值。
 * 兼容旧 payload 的 applied_seq 蛇形命名；pending 兼容布尔与数组（取条数）。
 */
export function sessionCheckpointFields(payload) {
  const out = {}
  if (!payload || typeof payload !== 'object') return out
  if ('seq' in payload) out.seq = payload.seq | 0
  const applied = payload.appliedSeq ?? payload.applied_seq
  if (applied != null) out.appliedSeq = applied | 0
  if ('pending' in payload) {
    out.pending = Array.isArray(payload.pending) ? payload.pending.length : !!payload.pending
  }
  if (typeof payload.title === 'string' && payload.title) out.title = payload.title
  return out
}

/**
 * 合并套件投影：project(payload, base) 返回扩展字段，叠加到通用信封上。
 * project 缺省或返回非对象时原样返回 base（内核默认 = 纯通用信封）。
 */
export function projectCheckpoint(payload, base, project) {
  if (typeof project !== 'function') return base
  const extra = project(payload, base)
  return extra && typeof extra === 'object' ? { ...base, ...extra } : base
}