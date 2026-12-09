# @capyclaw/demo-skill-demo-guide

演示工作台的技能包：只注册 `demo-guide` 一个 skill provider，正文在 `skills/demo-guide/SKILL.md`。

- 改正文：直接改 SKILL.md（frontmatter 的 name 必须与目录名、清单 provides.skills 一致）。
- 再加技能：skills/ 下加目录，在本包 plugin.mjs 的 implements 里多注册一个 skillProvider，并在套件清单的 provides.skills 里登记。
- 依赖宿主能力：在清单里把 requires 写清楚，不要在技能里绕过工具面直接调 HTTP。
