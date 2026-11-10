---
name: pptist-authoring
description: 成稿技能：把 deck_brief 写成一份稿件（ppt_write），由编译器排成 clean 版式；只做映射，不负责叙事、审美或审计。
whenToUse: 已经有方案骨架/大纲（deck_brief），或用户要求做一套新 PPT，需要从骨架落成干净排版时。
---

# PPTist 从骨架到成稿

本技能只负责 **deck_brief → 稿件 → deck** 的映射。叙事、设计、工具规则分别由独立技能负责；本技能只消费 `deck_brief` 并产出稿件。

## 前置

1. `ppt_capabilities` 确认 contract 2.x 和 `editorConnected`。
2. 没有 `deck_brief` 时，先由叙事技能产出封面/目录/brief/章节/总结论/行动的结构。
3. 默认 clean 预设已带设计基线；只有用户明确要求审美定制时，才另行加载设计技能。

## 唯一入口：写稿

成稿 = 写一份稿件，然后 `ppt_write({src})` 一次提交。**不要**用 `ppt_deck` / `ppt_page` 逐页搭（那是旧路径）；不要用 `ppt_element` 手摆坐标。几何、字号、留白、溢出全由编译器负责——你只决定「说什么、用哪种页型」。

稿件骨架：

```
---
title: <整套标题>
preset: clean
---

## <页标题> {#p1 layout=cover}
kicker: <栏目/场景>
subtitle: <一句话结论>

## <章标题> {#p2 layout=section}
index: 1

## <判断句标题> {#p3 layout=bullets}
- <要点，≤36 字>
  - <补充，≤60 字>

## <结尾> {#pN layout=end}
title: <下一步>
subtitle: <行动>
```

## 映射

`deck_brief` 的每一项落到一个块：

1. 封面 → `layout=cover`（`kicker` / `subtitle` 可选）
2. 目录 → 不单独出页；直接进章节过渡（必须目录时用 `bullets` 一页列 3–6 项）
3. 每章 → `layout=section`（`index` 填章号）+ 1–2 张内容页
4. 结尾 → `layout=end`

`layout_hint` 映射：

```text
big-number        → stat          （| 数值 | 说明 | 表格形式）
comparison/two    → two           （两个 ### 分栏）
timeline/bullets  → bullets
statement/quote   → quote         （> 引用行 + — 署名）
```

## 容量（硬约束，超了会被截断或丢弃）

| 版式 | 标题 | 条目 | 补充/说明 |
|---|---|---|---|
| cover | 30 | — | kicker 40 / subtitle 60 |
| section | 30 | — | subtitle 70 |
| bullets | 28 | 6 条 × 36 字 | detail 60 |
| two | 26 | 每栏 4 条 × 30 字 | 栏标题 20 |
| stat | 26 | 3 组 | 数值 10 / 说明 20 |
| quote | — | 引用 120 字 | 署名 30 |
| end | 20 | — | subtitle 60 |

- 每页只放一个观点；不要靠缩字号硬塞。
- 超过 30 页会被拒绝（`too-many-slides`，error）；这时要拆成两份 deck。
- 写完必须读返回的 findings：`truncated` 说明某句被截短了（改短或拆页），`layout-inferred` 说明你没写 `layout=`。

## 大稿

- 20 页以内一次 `ppt_write`。
- 超过 20 页：先 `ppt_write` 写前半 + `layout=end` 收尾，再 `ppt_edit` 用 `insert` 续写；每次不超过 40 条 ops。不要一次塞进 tool 参数。
- 每完成一版 `ppt_task action=checkpoint`，name 用 `draft-1` 这样的稳定名。
- 如果模型侧报 `tool input is invalid JSON`：不要原样重发；把稿件拆小后重试一次。

## 阶段落盘

每完成一个阶段（骨架/内容/视觉修正）调 `ppt_task action=checkpoint`；新会话先 `ppt_task action=status`。中断后从最近 checkpoint `restore`，不要从零重做。

## 成稿后

- 交付说明页数、每章一句话；不贴 JSON。
- 审计/截图/审美验收不在本技能内触发；用户明确要求时再由独立验收技能执行。
- 若成稿后用户要求改内容：走 `ppt_edit` 改稿，不要回头用 `ppt_deck` 重生成。

## 禁止

- 不要在本技能重新解释叙事或设计规则。
- 不要逐页 `ppt_element` 搭整套 deck，也不要用 `ppt_deck` 逐页搭。
- 不要把 5 条以上论据硬塞进一页；拆章，不要缩字号硬挤。
