---
name: demo-guide
description: 演示工作台：对一段文本做纯本地统计（字符、词段、行数），附带工作台自检。
whenToUse: 用户要把一段文字数一数（多少字、多少行、多少词段）或自检演示工作台时用它；文档编辑去 canvas，网页抓取去 browser，翻译/摘要/通用计算不归它。
---

# 演示工作台

> 这一页是给模型看的操作手册：写清楚有哪些工具（demo_*）、每个工具什么时候用、结果怎么读、边界在哪。

## 工具

- `demo_text_stats` —— 输入 `{ "text": "……" }`，返回统计：
  `{ chars, charsNoWhitespace, words, lines, nonEmptyLines }`。
  纯本地计算，不上传、不落盘；最长 100000 字符。
- `demo_ping` —— 自检：返回工作台状态快照（`suite / mountPath / version / uptimeSeconds`）。

HTTP 面同一套能力：`POST /api/stats`，body 为 `{ "text": "……" }`，响应形状与工具一致——UI 用的就是它。

## 边界

- 只做统计，不做改写、翻译、摘要、排版；这些请求请转到对应领域（canvas / browser 等）。
- 统计口径：字符按 Unicode 码点计；词段按连续非空白字符计；行按 CRLF / CR / LF 切分，空文本为 0 行。