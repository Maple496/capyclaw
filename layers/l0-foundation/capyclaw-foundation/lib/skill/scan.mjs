/**
 * 技能扫描：SKILL.md 目录 → dsh skills provider。
 *
 * 唯一实现已收敛到 @capyclaw/plugin-kit/skills/provider；本文件只做转发，
 * 避免 foundation 与 plugin-kit 各养一份解析器而分叉（BOM/块标量曾只在一边支持）。
 */
export { parseSkill, createSkillProvider } from '@capyclaw/plugin-kit/skills/provider'
