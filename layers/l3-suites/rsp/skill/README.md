# @capyclaw/rsp-skill-remote-screen

RSP/1 远程屏幕操控技能（`remote-screen`）。配合 `@capyclaw/rsp-workbench` 的 `rsp_*` 工具：
连接被控端 → 开局 `rsp_screen` 观察一次 → 之后每个动作带 `screenshot:true`（动作+观察一步完成，
同一帧不重复内联）→ 只在开局/等待/重连时才单独抓帧。

契约真源：`contract/rsp-contract.json`（由 `workbench/scripts/build-contract.mjs` 从工具注册表生成）。
工作流与硬规则见 `skills/remote-screen/SKILL.md`。