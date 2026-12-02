/**
 * 兼容外壳（已迁移）：工作台「面」装配的唯一实现在
 * `@capyclaw/foundation` 的 `lib/workbench/faces.mjs`，由内核挂成 `ctx.os.workbench`。
 *
 * 应用（L3 套件）应只调用 `ctx.os.workbench.*`，不再 import 本模块；
 * 这里保留 re-export 供独立运行（standalone relay）与既有调用方过渡，
 * 保证「只有一份实现」。新代码请勿新增对本模块的依赖。
 */
export * from '@capyclaw/foundation/workbench'
