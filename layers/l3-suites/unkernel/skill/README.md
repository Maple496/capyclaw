# @capyclaw/unkernel-skill-linux

Linux 沙箱技能包：只注册 `linux-sandbox` 技能（`skillProvider`），不提供任何工具。
真正的 `linux_term_exec` 工具面在工作台 `../workbench`，两者同属 `@capyclaw/unkernel-suite`。

## 为什么单独成包

技能是模型选择工具的入口说明，和引擎/工具面分开装配：
- 技能包只依赖 `os.skills@^1`，可以在没有沙箱引擎时单独加载（例如只读环境）；
- 工作台依赖 `os.workbench@^1`，负责 PTY、文件传输、回收；
- 两者的版本可以独立演进，技能的 `note` 会带上工作台版本，工具缺失或 major 不一致时
  提示用户安装/升级，而不是让模型猜。

## 结构

- `plugin.mjs` — `createPlugin` + `skillProvider({ name, skill: './skills/linux-sandbox' })`。
- `skills/linux-sandbox/` — 技能摘要与正文（SKILL.md 等）。
- `cordis.patch.yml` — 组装补丁。

## 验证

```bash
node --check plugin.mjs
npm run check:contracts
```

技能内容改动后，随工作台一起 `npm run assemble:unkernel` 并重启宿主；模型侧只认拼装产物。
