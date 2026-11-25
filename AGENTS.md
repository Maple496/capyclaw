# 工作区规则（用户制定，AI 必须遵守）

## 顶栏会话标签规则（最高优先级，用户亲自制定）

适用范围：`B/official/capyclaw-session-keeper`、`B/official/capyclaw-session-tabs`、
`A/projects/capyclaw/workbench`（宿主标签真源）及任何会向顶栏添加标签的代码。

用户要求（2026-11-25 原话）：**「用最简的规则，而不是每次都加新的补丁，导致整个管理越来越乱」**。
所以规则是**两条结构约束**，不是散落的检查点：

### 规则一：标签集合只有一份，只有宿主进程能写

- 真源 = `A/projects/capyclaw/workbench/lib/tab-store.mjs`，持久化在宿主 `work_meta`
  的 `session-tabs:v1`（`@capyclaw/work-store` 的 `ctx.workStore`）。
- 客户端（keeper / tabs / 任何窗口）只拿只读投影 `GET /capyclaw/session-tabs/state`。
- **客户端不得持有任何标签集合存储**：不得 localStorage/sessionStorage 落盘、不得跨窗口合并、
  不得 baseline/storage 事件跟随。多窗口互相覆盖因此在结构上不可能发生。

### 规则二：只有三个动作能改集合，来源白名单三选一

- 动作：`admit(id, source)` / `close(id)` / `move(id, toIndex)`
  （`POST /capyclaw/session-tabs/{admit,close,move}`，非法来源 ⇒ 400）。
- 来源白名单恰好三个，**不得增删**：
  1. `user-open` —— 人为点开（点击已有标签；标签栏「📌 固定当前会话到顶栏」）；
  2. `user-create` —— 人为创建（标签栏「+」）；
  3. `agent` —— AI 经特定接口派发（capyclaw_open_session / conductor_spawn_subsession ⇒
     宿主 `session-port.createSession` 成功后直接 `tabStore.admit(id,'agent')`）。
- 客户端唯一写法是把显式意图转交宿主（`keeper.manage/unmanage/move` → POST）。
  **心跳只判活，绝不纳入；不得推断用户手势；不得包装宿主 startSession。**
- 取舍（已获用户同意）：侧栏/快捷键打开会话**不再自动进顶栏**（那是宿主导航，不是标签动作）；
  需要它进顶栏时用户点 📌。少一条推断路径，就少一类「莫名其妙开标签」。

### 关闭 / 留存规则（2026-11-23 用户补充，不变）

标签只能人为关闭；重启/升级/刷新不丢标签（真源在宿主数据库）；运行中的会话一旦是标签就常驻；
关闭运行中标签必须先确认（在 session-tabs）。投影里已消失的会话显示 `missing`，也不自动移除。

### 会话独立性规则（2026-11-23 用户补充，2026-11-25 收敛为一道）

新会话不得继承旧会话状态（模式锁/草稿等）。保留：关闭仍空白（blank 且非 running）的会话时
顺手 `archiveSession`，宿主空白复用捡不到它；**有历史的会话绝不归档**。
已去掉「包装宿主 startSession 纠正复用」那道推断闸（Ctrl+N 保持宿主原生行为，且不进顶栏）。

## 变更管制（防复发条款）

- 以上规则是**用户规则**，不是实现细节。任何 AI 会话**不得**以「修漏洞」「统一管理」
  「体验优化」等理由新增标签来源、恢复自动纳入、放宽白名单，或在客户端另存一份标签集合。
- `test/rule-contract.cjs`（session-keeper）是规则契约测试，用源码结构钉死上述不变量。
  **如果你的改动使它失败，禁止修改该测试来迁就改动——停下，向用户说明并请求明确授权。**
  只有用户在当前对话中明确要求修改规则时，才可同步更新规则、实现与契约测试。
- 修改标签相关代码前，先读 `B/official/capyclaw-session-keeper/README.md` 的规则节。
- 工作区成员补登记（workspace-attach）只整理侧栏归属、**不加标签**，与本规则无关，保留。
- **事故记录（三次复发，同一个形状）**：
  1. 心跳自动纳入 running/mainView 会话 ⇒ 2026-11-23 规则先行重构移除；
  2. 2026-11-23 夜另一会话把「所有会话遵循同一套管理规则」误读为「所有运行中会话都要成为
     标签」，新增第四来源 `host`（session-watch 每 5s 纳入每个 live 会话）⇒ 2026-11-24 整条移除。
     教训：「统一管理」≠「自动纳入」；
  3. 2026-11-25 多窗口各持一份 ids、全量覆盖同一 localStorage 键 ⇒ 关掉的标签被别窗写回复活。
     当时用「读-合并-写 + storage 跟随」修，仍是补丁；同日按用户要求**把真源收敛到宿主**，
     客户端合并/手势/包装整段删除。
  **共同形状：存在第二份真源或第二个入口。** 排查任何「标签又冒出来 / 关不掉」时，先问这两件事，
  而不是再加一层拦截。