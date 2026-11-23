# @capyclaw/conductor-skill-router

能力路由引导技能（capability-router）。教 AI 在任务开始前，从 conductor 的**活注册表**发现已注册
能力与调用路径，按任务语义选择手段，而不是硬编码某个套件。

## 它做什么

- 注册 `conductor_guide` 工具：从活描述符面派生「任务 → 手段」报告。每个已注册能力给出
  直接工具名（`call.direct`）、conductor 桥接步骤（`call.bridgeStep`）、所属域（`domain`）、
  当前模式锁下是否可见（`modeVisible`）、提供方工作台（`surface`）。
- 新套件注册后自动出现在报告里——路由是注册表驱动的，不写死套件名。
- 先调 `conductor_guide` 决定用哪个能力 / 怎么调，再加载该套件自己的 skill 获取连接 / 令牌等细节。

## 形态

- `plugin.mjs`：经 `@capyclaw/foundation/abi` 的 `createPlugin + skillProvider`（`skill-provider@1`）
  进程内注册进 DSH 原生 SkillRegistry，`requires: ['os.skills@^1']`。
- `skills/`：SKILL.md 技能正文（路由引导）。
- `contract/`：能力契约。
- 随 conductor 套件分发（`dsh.bundle.patch`），不单独插 profile 行。

## 边界

本技能只做**发现与路由引导**，不实现编排逻辑（那在 conductor-workbench），也不持有套件私有细节
（连接 / 令牌在各套件自己的 skill）。依赖单向：技能 → 公共基建（foundation / tool-host 描述符面）。
