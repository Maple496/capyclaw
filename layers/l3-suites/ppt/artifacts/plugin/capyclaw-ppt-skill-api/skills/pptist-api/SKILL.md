---
name: pptist-api
description: PPTist Workbench API 操作手册：稿件真源（ppt_outline/ppt_write/ppt_edit/ppt_check）、工具契约、模型地址语法、容量、元素级逃生口、错误处理。
whenToUse: 需要调用 ppt_* 工具读写当前 PPTist deck、确认 contract、处理 Editor 连接/撤销/放映/截图/页面命令时。
---

# PPTist API 操作手册

本技能负责 **工具调用、稿件语法与检查验收**。方案叙事、设计审美由 `pptmaster-proposal` 负责；本技能不重复那套方法论，也不主动触发它。

## 核心事实：deck 是稿件的编译产物

这个工作台里，「演示文稿」有两层：

- **稿件**（唯一真源）：一段标记文字，一页一个 `##` 块，块上有稳定 id。
- **deck**：稿件编译出来的产物，负责渲染、导出、放映。

所以改 PPT = 改稿。只有稿件表达不了的东西（图片、自由排版、逐元素样式）才走元素级工具；那一步之后 deck 就不再等于稿件的编译结果，必须告诉用户。

工作台里有对应的稿件面板，用户会在那里自己改稿，保存后 deck 立即同步。所以动手前先 `ppt_outline` 读现状，不要凭记忆 `ppt_write` 整份覆盖。

## 启动

1. 调 `ppt_capabilities`：确认 `contractVersion` 为 2.x，并读取 `editorConnected`、`hasDeck`、`slides`、`seq`。
2. 调 `ppt_outline` 读稿：拿到块 id、版式、标题、findings 与稿件原文。**不确定现状或需要块 id 时读一次**；已经读过、用户只是点名改某页，就直接 `ppt_edit`（id 可写序号或标题）。
3. 工具参数的权威来源是工具定义本身（每个 `ppt_*` 工具都带 parameters schema）。**不要**去读 `references/tool-contract.md`：它在安装包里、位于 workspace 之外，sandbox 可能读不到，全盘搜索只会拖死这一轮。
4. 编辑器未连接时，把 `ppt_capabilities` 里现成的 `editorPath` 给用户，或让用户从 DSH 面板打开工作台；页面加载后自动连接，不要循环重试。

## 工具面

| 组 | 工具 | 用途 |
|---|---|---|
| 契约 | `ppt_capabilities` | contract、工具清单、运行时状态 |
| **稿件（默认路径）** | `ppt_outline`、`ppt_write`、`ppt_edit`、`ppt_check` | 读稿 / 整稿成稿 / 按块改 / 只校验不写 |
| 验收（按需） | `ppt_inspect`、`ppt_audit`、`ppt_get_deck`、`ppt_screenshot` | 版面体检（逐元素字号/行数/溢出/重叠，不需要编辑器）/ 确定性审计 / 结构读取 / 单页画面（`engine: auto`：编辑器在线取真实像素，不在线自动走 LibreOffice 离线渲染） |
| 旧成稿路径 | `ppt_deck`、`ppt_page` | 结构化大纲成稿；只在用户给了大纲时用 |
| 图片检索 | `ppt_images` | 纯搜索，返回候选直链（不下载） |
| 逃生口 | `ppt_text`、`ppt_style`、`ppt_recolor`、`ppt_element`、`ppt_image`、`ppt_slide`、`ppt_fill` | 文字/样式/换色/元素/图片/页 |
| 控制 | `ppt_history`、`ppt_present`、`ppt_apply` | 撤销重做/放映/底层逃生口 |
| 恢复 | `ppt_task` | status/list/checkpoint/restore，长任务每阶段保存 |

## 稿件语法（写 `ppt_write` / `ppt_edit.text` 时用）

```
---
title: 复购率为什么在掉
preset: clean
---

## 封面 {#p1 layout=cover}
kicker: 增长诊断
subtitle: 一份给管理层的判断

## 三个原因 {#p2 layout=bullets}
- 首单补贴退坡，复购没有接上
  - 新客 30 天复购从 41% 掉到 33%
- 履约时效在华东恶化

## 两栏 {#p3 layout=two}
### 左栏标题
- a
### 右栏标题
- b

## 数字 {#p4 layout=stat}
| 70% | 复购率 |
| 3.5x | 提速 |

## 金句 {#p5 layout=quote}
> 复购是唯一还健康的指标

— 运营负责人
```

- 版式 10 选 1：`cover` `section` `bullets` `two` `stat` `table` `chart` `formula` `quote` `end`；省略 `layout=` 时按内容推断，并在 findings 里给 `layout-inferred`。
- 块 id（`{#p3}`）是稳定寻址。省略 id 会按位置派生成 `p1/p2…`，一旦增删页就会漂移——所以新建页时**总是写 id**。
- 容量：bullets 每页 6 条（每条 36 字、补充 detail ≤60 字）、two 每栏 4 条（30 字）、stat 3 组（数值 10 字/说明 20 字）、quote 120 字、title 26–30 字。超了会 `truncated` / `dropped`，不会报错失败。
- 视觉也在稿件里：整份底色/强调色写 frontmatter（`background:` / `accent:`），单页写那一页的字段；`notes:` 是演讲者备注；`![说明](地址)` 是配图（只在 cover / bullets 有位置）。深底会自动配白字。
- 表格 / 图表 / 公式也在稿件里，都不用写坐标：
  - `table`：`| 列一 | 列二 |`，首行是表头。
  - `chart`：```` ```chart ```` 围栏，键 `type:`（bar/column/line/area/pie/ring/radar/scatter）、`labels:`、`series:`（`;` 分多组）、`legends:`、可选 `smooth:`/`stack:`/`horizontal:`。
  - `formula`：`$$ TeX $$`，可选 `caption:`。
- 自由排版、逐元素样式微调**不在稿件语法里**，走临时层（元素级工具），用完要说明「下次改稿会重排」。

## 调用规则

- 改一条要点 = `ppt_edit({ops:[{op:"replace", id:"p2", text:"- 一\n- 二"}]})`。不要为了改一条而重发整稿。
- 换版式 = 在 ops 里 `{op:"replace", id, text}` 重写块内容，或整块 `insert` 一页新版式再 `remove` 旧页；`ppt_check` 可以先干跑看后果。
- `ppt_check` 不写盘，适合「先看看这样改会截断什么」。
- 读 findings 的判断：`error` = 没落盘；`truncated` = 文案被截短；`dropped` = 超容量丢弃；`layout-inferred` = 版式是猜的；`field-ignored` = 这个版式不吃你写的字段。
- `deck-rebased`（warn，不是拒绝）：deck 与稿件不一致（画布手动改过或用过元素级工具），已按稿件重建，那些改动不再保留。要保住视觉就写进稿件；`force` 不需要、也不该拿来抢救画布改动。
- 用户说「背景/页面/幻灯片/标题」指编辑器里当前这份 deck，不是网页或本地文件。
- 只有一种交付形式：就在这份 deck 上改。不要主动提议网页版、单文件 HTML 或导出 pptx；用户要导出时再说，不要把导出当成并行路径。
- 用户给本地 `.pptx` 路径时，用 `ppt_import_pptx({path})` 打开；导入的页没有稿件身份，之后改这些页仍要读一次 `ppt_outline` 确认是否为空稿。
- 改整体背景/配色：改稿件 frontmatter 的 `background` / `accent`（持久、且自动配对比色）。`ppt_recolor` 只用于临时预览，用完提醒下次改稿会恢复。
- 新建 deck 默认 `ppt_write`；`ppt_deck` 只在用户已给出结构化大纲时用，两条路径不要混着改同一份 deck。
- 图片用 `ppt_image`（attachment_id/path/src）；也可以写进稿件 `![说明](地址)`——写稿路径会自动读取字节、按 sha256 存进媒体仓，稿子里只留 `@media/<sha256>`（deck 里是 `<base>/media/<sha256>`），导出时才内联；两条路用同一个媒体仓。不要用 shell 找图。
- 检查/审计/截图验收的口径见下方「检查与审计」；叙事与设计审美由 `pptmaster-proposal` 按需触发。
- `ppt_apply` 只在专用工具覆盖不了时用。
- 工具返回已含回执；不要重复验证或贴 JSON。

## 大稿拆分

- 20 页以内一次 `ppt_write`。超过 20 页：先 `ppt_write` 写前半 + `layout=end` 收尾，再 `ppt_edit` 用 `insert` 续写；每次不超过 40 条 ops，不要一次塞进 tool 参数。
- 每完成一版 `ppt_task action=checkpoint`（name 用 `draft-1` 这类稳定名）；新会话先 `status`，中断从最近 checkpoint `restore`，不从零重做。
- 模型侧报 `tool input is invalid JSON`：不要原样重发，把稿件拆小后重试一次。
- 超过 30 页会被拒（`too-many-slides`，error）：拆成两份 deck，不靠缩字号硬塞。

## 检查与审计

用户要求检查/审计/验收/截图，或说「某页布局不对/文字挤在一起/看看效果」时：

- **先 `ppt_inspect`，不要先截图**：它逐元素给位置/尺寸/字号/排几行/需要多高/盒子多高，指出溢出文字会压住哪个元素；不需要编辑器在线、每次结果一样。它答几何问题（溢出/越界/重叠/字号过小），答不了审美（配色/留白节奏）。
- **`ppt_audit` 以 `pass`/`blocking` 为准**，`score` 只作参考。`pass:false` 或有 `error` 时不得说「审计通过」，逐条列 `blocking` 的页/元素/问题。硬错误：文字越界/溢出、文本重叠、`duplicate-text`（同文案叠两层）、`text-invisible`（文字与自身高亮同色）、`text-occluded`（被上层遮挡）、`contrast`、`repeated-layout`（大块装饰版式重复 ≥3 页）。`warning` 逐条说明是否可能误报；密度/配色漂移/重复图片通常要处理。
- **截图按需，且有预算**：需要真像素（配色观感/图片构图）或用户明确说截图才 `ppt_screenshot`。三条硬规矩：
  - 几何问题（溢出/越界/重叠/字号小/文字挤）一律用 `ppt_inspect`，**不要截图**——截图看不出「差几个像素」。
  - 整份缩略拼图（不带 `slide`）**一轮对话最多一次**，且它只用来整体看节奏；回执自己会说「每页很小」，看见了就不要再要第二张。
  - 单页截图只对**刚改过的那几页**取，不要为了「再看看」重取同一页；同一页第二次截图基本说明前一次的结论没写下来。
  - 问「第 N 页」必须带 `slide`（1 起，也认 `#p3`/标题），否则只是拼图。`engine:auto` 在线取真实像素、不在线自动 LibreOffice 离线渲染（约 5s，排版近似），报告时如实标明离线。
- **结论落到稿件改法**：改短文案、换版式、拆页；字号由版式决定不能单独调，不要挪坐标去「修」。试了两次仍判断不出就直说「这一页我看不清」，不靠读源码/探接口猜。
- 报告只说：检查了哪些页、`pass` 状态、`blocking` 列表、warning 判断、是否截图。只有 `pass:true` 才能说「审计通过」。审计口径详见 `references/visual-qa.md`。

## 产物地址（发给用户看的链接）

导出图片、或把 HTML 版演示文稿写到磁盘之后，如果用户要「给我个链接 / 在浏览器里看」：

- 用 `gateway_publish` 发布那个文件或目录（`path` 单个文件，`dir` 整个目录），把返回的 `open` 原样给用户。
- 不要自己拼地址、不要起静态服务器、不要把本机路径当链接给出去。
- 不要发布 `workspace` 之外的文件，也不要发布含密钥、日志、`.env` 的目录。
- 发布是「登记」不是「上传」：文件仍在原位置，之后改名或删除会让链接失效。

## 错误处理

- `refusal:"compile-error"`：稿件结构不成立（如 `layout=two` 却没有 `###` 分栏、`layout=stat` 却没有表格）。按 findings 的 `where`（页 id）修那块，不要换工具硬试。
- `refusal:"edit-error"`：块 id 找不到或重复。回 `ppt_outline` 拿真实 id，不要猜。
- `deck-rebased`（warn）：见上，改动已被稿件重建覆盖，说明一句即可，不要重试。
- 参数不合法：按返回的字段名修正，不要换工具硬试。
- 模型侧报 `tool input is invalid JSON`：工具没有执行；缩小本次参数后重试一次。
- 页号越界：先 `ppt_get_deck` 确认真实页数。
- 截图超时：让用户刷新编辑器；不要循环重试，也不要用审计代替截图。
- 长任务：每完成一个阶段 `ppt_task checkpoint`；新会话先 `status`。
