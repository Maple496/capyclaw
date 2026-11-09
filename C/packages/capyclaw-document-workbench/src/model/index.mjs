/**
 * 文档模型层（标准件）：稳定 ID + 清单投影 + 定位器 + 编辑计划 + 校验。
 *
 * 这是「PPT 一次读就能按元素 ID 精确修改」那条路径的通用实现。
 * 新的文档类桥只需提供 schema 适配函数，就能复用同一套读写语义：
 *
 *   const manifest = buildManifest(doc, schema)
 *   const node = locate(manifest, { page: 2, role: 'title' })
 *   const plan = planEdit(manifest, [{ locate: node.id, patch: { text: '新标题' } }])
 *   const { doc: next } = applyPlan(doc, plan, schema)
 */
export * from './ids.mjs'
export * from './manifest.mjs'
export * from './locate.mjs'
export * from './ops.mjs'
export * from './validate.mjs'
export * from './audit.mjs'
export * from './conformance.mjs'
