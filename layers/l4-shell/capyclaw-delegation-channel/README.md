# @capyclaw/delegation-channel

**锁定会话的「委派出口」+ 子代理的「工作边界」**——不做新传输，只补 DSH 原生子代理缺的那两段话和一道闸。

## 解决什么问题

`mode-gate` 把会话锁到某个领域（ppt / canvas / rsp / browser / mail…）后，系统提示只说了两件事：
「必须用 `${kind}_*` 专用工具」和「确需其他领域，请提示用户新开会话」。于是模型在 ppt 会话里
遇到「还需要上网找素材」「还需要发封邮件」时，**只会停下来让用户新开一个会话**——即使 DSH 本身
就有 subagent 通道（智能体团队也建立在它上面）。

同时反方向也没人管：子代理被派出去后，如果它直接调 `ppt_write`，写进的是**它自己的会话**里的
deck，父会话根本看不到——静默丢工作，比报错更糟。

本插件补的正是这两处：

| 层 | 作用对象 | 内容 |
|---|---|---|
| 出口政策（system prompt 段） | 已锁定的会话 | 可以派 subagent；怎么派；三条红线 |
| 委派纪律（system prompt 段，短版） | **未锁定的顶层会话** | 交接单、字节走 `@file`、并行/等待、两段式、大扇出用 workflow |
| 子代理契约（system prompt 段） | 子代理会话（父锁没锁都给） | 不要碰父会话锁定的领域；只回传素材/结论/路径 |
| 硬闸（tool guard） | 所有会话 | 派发时传系统临时目录路径 ⇒ 拒；子代理调父锁领域工具 ⇒ 拒；子代理调 `mode_lock` ⇒ 拒 |

> **2026-11-27 修正**：旧版对未锁定会话返回空串、对「父未锁的子代理」也完全不干预。取证结果
> 是 888 个会话里只有 2 个见过本插件的提示段（多数派发发生在未锁定会话），89 次派发只有 1 次
> 写了 `【领域】`、1 次提到 `@file`。委派纪律与锁无关，现在对所有会话下发。

## 子会话能力分配契约（唯一机制）

> **子会话的能力只在派发时分配，分配点只有一个：父会话在派发 prompt 的第一行写
> `【领域】<name>`。** 单值、不写候选、不点名具体工具。

写进 prompt 的样子（六段，缺哪段就在子代理那边变成猜）：

```
【领域】mail
【产出】把 @file/f_xxx 作为附件发到 a@b.com，主题「…」
【来源】文件中心 @file/f_xxx；正文用上面那三行
【形态】发送结果 JSON
【回传】{"ok":true,"messageId":"…"} / {"ok":false,"reason":"原始报错","tried":[…],"need":"…"}
【禁止】不要改收件人、不要顺手发别的
```

这次派发不需要任何领域能力（只读文件、检索、算一遍）时，同位置写 `【领域】none`——它同样是一行单值，
不是「省略」。缺这一行会被硬闸拒掉，所以「不分配」也必须显式说出来。

为什么必须是「父会话定、单值、第一行」：

- **认领不可逆。** 套件在子会话首次写入时认领该会话（`claimSessionMode` 无 unlock，终生固化），
  选错领域的代价是**整个子会话报废**，必须重派重跑。把不可逆决策交给信息更少的一方不划算。
- **子会话会漂移。** 2026-11-27 实测（T4）：子代理 `web_fetch` 失败后**自行跨到 browser 领域**
  兜底 `browser_navigate`；那次只是碰巧没外网才没让它把会话认领掉——一旦成功，后续本领域
  工作全部报废。
- **选项会稀释注意力。** 给「你可以自己挑领域」这种自由度，模型会把预算花在挑上，
  而不是把活干完；单值声明让它只关心「在这个领域里怎么干」。

配套的硬闸有三条，前两条在**派发那一刻**判定（`toolGuard` 拿得到 `arguments`）：

1. **已锁定的会话派发 `subagent` / `subagent_fork` 时，prompt 第一行必须是领域声明**——缺了直接拒，
   派发根本没发生，错误信息里带可照抄的写法。只读/检索/计算的那一次也要显式写 `【领域】none`。
2. **子代理不得调用 `mode_lock`**（自锁/改派一律拒绝）。
3. **子代理不得调用「父会话锁定领域」的工具**（执行期拒绝，见下）。

闸 1 之所以能上闸：DSH 的 toolGuard 在 dispatch 之前执行，`execution.arguments` 已是快照
（`@deepseek-ai/dsh-tools` 的 `src/pipeline.ts`，`prepare()` → `checkGuards(exec)` 早于派发）。

闸 1 **只校验「有没有写」，不校验「写得对不对」**：领域名单由各套件在隔离环境里注册，
根 `toolHost` 的 `knownKinds()` 只报得出规范白名单那几个（实测：`browser / canvas / capyclaw /
ppt / rsp / works`，而 `mail`、`linux` 都是合法派发目标）。拿它做准入会把正常派发误杀，
所以写错的值交给子代理侧 fail-closed 兜住：没有 `【领域】` 行、或声明了它拿不到的领域时，
它只做文件/检索/计算类工作，碰到领域工具就停下回报。

「子代理实际用了哪个领域的工具」只在**执行期**拦，不在派发时猜。

领域名单不写第二份：一律来自 `toolHost.modeGate.knownKinds()`（路由卡单一真源）。

## 硬闸只有四条规则

> 0. **派发 prompt 里传系统临时目录路径 ⇒ 拒**（`…\Temp\…`、`/tmp/…`、macOS 的 `/var/folders/…`；
>    只要同一条 prompt 里给了 `@file/<id>` 就放行）。理由：子代理看不到父会话的临时目录，而每条
>    临时路径都是「文件进入系统」的第二个入口——字节只走文件中心。**仓库内路径不拦**：子代理默认
>    继承父会话工作目录，仓库里的文件（含 `.tmp-*` 之类的仓库内临时脚本）它读得到，拦了属误拦；
>    仓库内绝对路径也是正常的只读定位信息，实测大量派发都带。
> 1. **已锁定会话派发子代理，prompt 第一行必须声明领域**（缺 ⇒ 拒，不产生子会话）。
> 2. **子代理不得调用 `mode_lock`**（能力只在派发时分配）。
> 3. **子代理不得调用「父会话锁定领域」的工具**（执行期拒绝）。

第 3 条的理由不是洁癖，而是数据归属：ppt 的 deck、canvas 的文档都按会话绑定在父会话的 store 里
（app 仓 `../capyclaw-app-suites/layers/l3-suites/ppt/src/server/store/sessions.mjs` 的 `sessionId:key`）。子代理是独立会话，
它写出来的东西父会话看不到 ⇒ 必须由父会话自己用 `kind_*` 工具完成。

其余一律放行：子代理去 `browser_*` 采集、用 `mail_compose` 存草稿、用 `write` 落文件，都不拦。
父会话没锁的子代理照样拿子代理契约（红线与锁无关），但第 3 条按「父锁为空」自然不触发。

## 三道红线（写在提示里，不靠模型自觉的部分才进代码）

1. **子代理不得代写本工作台**——由上面的硬闸执行，不依赖模型记忆。
2. **子代理不得做「未经用户确认」的发送、删除、下单、支付等不可逆动作**——DSH 子代理的
   approvalPolicy 固定是 `never`（见 `dsh-subagent/src/child-agent.ts` 的
   `captureDelegatedPolicyOverrides`），它没法向用户确认。注意这里刻意**不写「发送回到父会话」**：
   父会话锁在 ppt 时，它自己调用 `mail_*` 会被 mode-gate 拒掉，根本发不了。正确流程是**两段式**：
   ① 派采集/草拟子代理，邮件做到「草稿」为止并回传草稿 id；
   ② 父会话在对话里把收件人/主题/正文交给用户确认；
   ③ 确认后派一个只做这一件事的执行子代理，prompt 写明「用户已确认，只发送这一份草稿」，
   **并带上真实对象的 id**（草稿 id / 邮件 id / `@file/<id>`）与据此可核对的字段，把它的活限定成
   三步：读该对象核对字段 → 执行这一件事 → 核对结果（Sent 里有、Drafts 里没了）。不要让它自己
   翻找目标、也不要让它重新拟稿——审批对象是用户确认过的那一份，换一份就失去了确认的意义。
   （这条是**判据**，不是对某次事故的补救：2026-12-01 实盘 session-3d3e7b5b 里，起草与发送两个
   子代理都一次做对了，缺的只是「做对了」此前只以散文隐含在「只做这一件事」里——写成三步之后，
   执行子代理的调用序列可以被对照判定有没有越界。）
   这一条是**文案约束**，见下方「已知边界」。
3. **一点一次**：一个子代理只做一件事（采一批素材 / 起一份草稿）。子代理首次写某领域时会被
   该套件认领锁定（work-store 的锁终生固化），塞多件事会让它自己被锁死。

## 字节怎么在父子之间走：复用文件中心，不造第二条通道

本插件**不带任何文件传输**——它只传文本（提示词 + 子代理的最终回复）。字节产物走的是已有的
**文件中心**（`@capyclaw/capyclaw-file-center`，工具面 `file_put` / `file_path`）：

- `file_put` 默认 `scope=work`、`workId=main`，所以**同一 work 下的父会话和子代理天然共享**
  同一批条目：子代理入库，父会话 `file_list` 就看得见（见 file-center README 的「跨会话共享」）。
- 子代理只把 `@file/<id>` 回传，父会话用 `file_path` 换本机绝对路径，或直接把 `@file/<id>`
  交给下游（`mail_compose` 的 `attachments` 就接受它）。
- 文件中心还支持 `origin=attachment` 的零拷贝登记（`files.link`）：聊天上已存在的附件只需登记引用，
  字节不复制第二遍——这也是「不复制字节」那条互操作规范落地的位置。

为什么不在本插件里另做一套？因为那会变成第二个「文件进入系统的入口」，正是要消掉的形状
（AGENTS.md 变更管制：第二份真源 / 第二个入口）。通道负责**语义**（谁能派、派什么、替谁做不了主），
文件中心负责**字节**（存在哪、谁可见、怎么取）。

### 标准走法：ppt 出稿 → 公共文件夹 → 子代理发邮件

用户举的例子就是这条链，两个方向都只走文件中心：

1. **出站（父 → 子）**：ppt 会话导出 deck → `file_put` 入库（默认 `scope=work`，这就是父子共享的
   **公共文件夹**）→ 拿到 `@file/<id>` → 派子代理时把句柄写进 prompt：
   「用 `mail_compose` 的 `attachments` 把 `@file/f_xxx` 发到 a@b.com」。
2. **子代理侧**：拿 `@file/<id>` 直接用（`file_path` 换路径，或原样交给下游工具），
   不要要求父会话重发本机路径，也不要另找来源重下一份。
3. **回传（子 → 父）**：子代理有产物同样 `file_put` → 只回 `@file/<id>` → 父会话 `file_path`
   或直接交给下游。

**不要传本机临时路径**：子代理看不到父会话的临时目录，而且每条临时路径都是「文件进入系统」的
第二个入口。2026-11-27 起这条不再只是文案——`checkDispatch` 里有 **rule 0 硬闸**：
派发 prompt 命中 `…\Temp\…` / `/tmp/…` / `/var/folders/…` 且同一条 prompt 没给 `@file/<id>` ⇒ 直接拒绝，
文案要求先 `file_put` 再写句柄。仓库内路径不拦（子代理继承同一工作目录、读得到；绝对路径则是
只读定位信息，实测大量派发都带）。
提示侧仍同时在两段契约里写明，测试（`test/channel.test.mjs` 的「出站交接」用例）两侧都钉住。

## 已知边界（有意为之，不是没做完）

- **硬闸是「执行时拒绝」，不是「隐藏工具」。** 子代理仍然看得见父锁领域的工具，调了会被拒并
  拿到一句可读的理由（`DELEGATION_CHANNEL_BLOCKED`）。没做 `when` 过滤的原因有两条：
  1. 可见性按每步 agent 求值，而 `mode-gate` 的 `whenFor` 只传 `sid` 不传 session 对象，
     要做父锁判定就得改 `capyclaw-tool-host`——那就不再是「独立插件」；
  2. 在插件里再挂一套 `when` 去过滤同一批工具，等于给工具面开了**第二份真源**
     （AGENTS.md 变更管制里反复记过的「事故形状」）。
  而且隐藏工具会让模型以为「我没有这个能力」进而改用 `pwsh`/`write` 绕过，硬拒则会明确告诉它
  「回父会话做」——后者对模型更可行动。
- **发送类动作没有硬闸。** 要硬拦就得有一份「哪些工具需要用户确认」的清单，那是第二份领域/
  政策真源，与「最简规则」冲突。当前用提示约束（两段式：草稿 → 用户确认 → 执行子代理），
  用户确认成本很低。
- **只认一层**：父会话自己是不是子代理，不影响判定（孙代理同样按最近一层父锁算）。
- **读锁走官方门面**：会话锁从 `ctx.os.works.getSessionMode` 读（foundation 的宿主门面，
  work-store 缺席时是 `null`），拿不到才退回裸探测 `ctx.workStore`——插件单独启用、
  基础套件还没就绪时也能工作。工具 → 领域则仍探测 `ctx.toolHost.modeGate.domainOf`：
  `ctx.os` 目前没有暴露 modeGate，这与 `capyclaw-suite-kit` 探测 toolHost 的做法一致。

## 启用

本插件是纯宿主侧插件，用到的服务全部**可选**（`ctx.os.works` / `ctx.toolHost` /
`ctx.tools` / `ctx.systemPrompt`），任一缺席则对应能力自动降级为空操作，不会阻断激活。

1. profile 依赖里加 link（`@capyclaw/foundation` 是本仓插件的基础契约，通常已在依赖里）：

```jsonc
// ~/.dsh/profiles/<name>/package.json
"dependencies": {
  "@capyclaw/foundation": "^0.1.14",
  "@capyclaw/delegation-channel": "link:C:/.../layers/l4-shell/capyclaw-delegation-channel"
}
```

2. bundles 里加一行（放在 `@capyclaw/framework` 之后即可；插件用 `ctx.inject` 兜底加载顺序）：

```jsonc
"dsh": { "profile": { "bundles": [ ..., "@capyclaw/framework", "@capyclaw/delegation-channel" ] } }
```

3. 装依赖并**重启宿主**：

```pwsh
cd ~/.dsh/profiles/<name>
npm install --no-audit --no-fund
# 重启 DSH 宿主
```

4. 自检：锁定任意会话后，系统提示里应出现 `【委派通道（子代理）】` 段；
   派一个子代理后，它的提示里应出现 `【子代理通道】`。
   **未锁定会话现在也有 `【委派通道】` 段的短版**（2026-11-27 起）——它不再返回空串，
   所以在任何顶层会话里搜「文件中心」都应能搜到本插件写的交接单段落。

## 配置

```js
apply(ctx, {
  enabled: true,        // 总开关
  guard: true,          // 硬闸
  prompt: true,         // 两段提示
  sectionName: 'capyclaw:delegation-channel',  // 段名（不建议改）
  order: 910,           // 排在 mode-gate 的 900 之后
})
```

段名**故意独立于** `capyclaw:session-mode-lock`：mode-gate 的段是「锁定→感知文本，
未锁定→路由表」的二选一，共用段名会互相覆盖。

## 测试

```pwsh
cd layers/l4-shell/capyclaw-delegation-channel
node --test --test-isolation=none test/*.test.mjs
# 或 npm test（同上）；或在根仓库跑 npm --prefix layers/l4-shell/capyclaw-delegation-channel test（已含在 test:all 里）
```

`test/channel.test.mjs` 钉策略不变量（出口政策必须给出 subagent 这条路、三条红线、硬闸只拦
父锁领域、临时路径交接被拒、未锁定会话也有委派纪律、依赖缺席降级），`test/plugin.test.mjs`
钉接线（段名/order、guard 真的挂上了、不注册任何工具、可完全卸载）。当前共 49 条。

## 与 DSH 智能体团队 / Agent Preset 的关系

- **通道** = DSH 原生 `subagent`，本插件不管传输、不管任务板、不新增工具。
- **智能体团队**（`team_task_*` + subagent）与本插件正交：开了团队后，锁定会话可以派队友去
  网采、把进度记在任务板上，本插件的两段提示与硬闸照常生效。
- **Agent Preset** 是另一条轴（子代理带哪些插件/人格/模型），需要时用
  `@deepseek-ai/dsh-agent-preset` 声明预设，再用 `subagent { agent_preset: '...' }` 指定；
  与本插件不冲突，也不被本插件依赖。