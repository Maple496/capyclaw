# @capyclaw/rsp-skill-remote-screen

RSP/1 远程屏幕操控技能（`remote-screen`）。配合 `@capyclaw/rsp-workbench` 的 `rsp_*` 工具：
连接被控端 → `rsp_screen` 观察 → 按帧像素坐标操控 → 抓帧验证。

契约真源：`contract/rsp-contract.json`（由 `workbench/scripts/build-contract.mjs` 从工具注册表生成）。
工作流与硬规则见 `skills/remote-screen/SKILL.md`。