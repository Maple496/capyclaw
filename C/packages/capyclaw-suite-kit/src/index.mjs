// @capyclaw/suite-kit 主入口（P2-12：双重身份显式文档化，暂不拆包）。
// 本包同时是：
//   构建期库 —— manifest/compose/profile/domain/artifacts/activation-registry
//              （清单校验、组合、profile 安装、领域解析、artifact 打包）；
//   运行时库 —— capability/orchestration/embed/surface/host（能力描述符、编排闸/Mandate/
//              事件、嵌入握手、surface 挂载、套件宿主脚手架），被 capyclaw/rsp/conductor 等
//              套件工作台在运行时 import。
// 依赖方向严格单向：运行时模块绝不 import 构建期模块（运行时内部 surface → embed、
// host → capability；host 另依赖 @capyclaw/plugin-kit/service/api 纯契约断言）。
// 根入口 export * 同时导出两类；运行时消费者应优先走子路径（./capability 等），
// 避免把构建期代码拉进运行时依赖图。
// 为什么不拆：拆包会破坏 9 个项目的 import 面，收益不抵成本；
// 决策记录与模块归属清单见 README「双重身份：构建期库 + 运行时库」。
export * from './manifest.mjs'
export * from './capability.mjs'
export * from './orchestration.mjs'
export * from './embed.mjs'
export * from './surface.mjs'
export * from './host.mjs'
export * from './compose.mjs'
export * from './profile.mjs'
export * from './domain.mjs'
export * from './artifacts.mjs'
export * from './activation-registry.mjs'
