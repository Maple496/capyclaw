/**
 * capyclaw-works-suite 套件壳。
 *
 * 套件本身不承载运行时逻辑：功能行是 @capyclaw/offline-ddr0（见 dsh-suite.json
 * 的 rows 与 cordis.patch.yml）。这里只导出组合标准件要求的 name/apply 空壳，
 * 与 launch-engine-suite 等纯打包套件一致——零 agent 工具、零技能。
 */
export const name = 'capyclaw-works-suite'
export function apply() {}
