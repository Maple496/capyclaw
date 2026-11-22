# capyclaw-conductor-suite — Conductor 编排套件

跨套件编排器：发现能力 → 计划 → 闸控执行 → 会话级事件流。**编排器是平级作品**——它与 ppt/canvas/capyclaw 没有本质区别，只是能力范围是「调度」；可替换（自研或 dsh-superagent 参考实现）、可嵌套、可被嵌入。套件不认识编排器，编排器也不硬依赖任何套件：一切经统一能力描述符发现 + HTTP MCP 调度。

## 能力（6 工具，2 能力组）

| 工具 | 描述符 | 说明 |
| --- | --- | --- |
| `conductor_discover` | `conductor.orchestrate.discover` | 按名字/产出类型/语义能力发现提供方 |
| `conductor_plan` | `conductor.orchestrate.plan` | 创建编排计划（步骤用 name/capability/produces 之一定位能力） |
| `conductor_run` | `conductor.orchestrate.run` | 顺序执行；遇闸/登录/错误即停链 |
| `conductor_gate` | `conductor.orchestrate.gate` | 确认闸 approve（签发不可变 Mandate）/ reject（**risk:high**） |
| `conductor_status` | `conductor.orchestrate.status` | 计划状态 + 事件游标 |
| `conductor_spawn_subsession` | `conductor.subsession.spawn` | 借 `session:subsession` 提供方（如 capyclaw-suite）发起子代理对话 |

## 三条硬规则（标准 §C）

1. **闸是唯一入口**：`risk:high`/`confirm:true` 的能力没有有效 Mandate 绝不执行；Mandate 不可变、不跨会话、可过期、可钉产物（`scope.artifactIds`）。
2. **登录不崩链**：需要登录态的步骤暂停为 `login`，用户在会话内接住登录后重跑续链。
3. **不自我递归**：conductor 自己也声明 `produces: session:subsession`（委托产出），spawn 时发现提供方会排除本套件。

## 编排器作品化（标准 §C.8）

有 `ctx.workStore` 时，每个计划即一件作品：`ensureWork(suite:'conductor', kind:'plan')` + `writeState` 镜像 + 事件进 journal；无 workStore 时纯内存编排，不阻塞。编排器自己同样受闸约束、同样可被更上层编排。

## 会话级闸 UI

`/capyclaw/conductor/`：计划列表 + 步骤时间线（确认闸 accept/reject、登录重跑）+ 实时事件流（2.5s 游标轮询）+ 子代理发起面板。嵌入模式经 `attachSurface`（suite-kit）提供 `/embed.js` 握手客户端与 `/api/surface`；confirm 事件转发父窗。

## 依赖

- `@capyclaw/tool-host` ≥0.2.0（描述符面）、`@capyclaw/service-host`；`@capyclaw/work-store` 可选。
- 子会话能力来自运行时发现（安装 capyclaw-suite 后即可用），**清单里不声明对它的依赖**。

## 测试与验证

```pwsh
cd workbench
node --test --test-isolation=none test/*.test.mjs   # 13 用例：引擎单测 + 真 capyclaw 端到端
node ../../../scripts/verify/verify-conductor-loop.mjs  # 发现→pptx 信封→登录闸→确认闸→Mandate→发布
```
