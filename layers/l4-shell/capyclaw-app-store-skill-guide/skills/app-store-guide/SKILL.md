---
name: app-store-guide
description: 应用商店：社区 app-suite 的目录/简介/安装/卸载/展示管理；新任务先读 app 简介判断能否靠安装新插件解决。
whenToUse: 用户要打开应用商店、装/卸载插件、给插件排序、问「有没有能做 X 的插件」，或新任务超出已装领域能力面时用它；已装领域的具体操作（做 PPT/写文档/开网页/看屏幕/收发邮件/跑沙箱）直接进对应领域，不要绕商店。
---

# 应用商店（app-store-guide）

社区 app-suite 的目录、简介、安装、卸载与展示管理。本技能教你**用商店解决新任务**：先判断、再安装、后验证。

## 什么时候用

- 来了一个新任务，而当前已装套件的能力面覆盖不了它（例如要处理 git 仓库、要翻译长文）。
- 用户问「有没有能做 X 的插件 / 应用商店里有什么 / 帮我装一个 X」。
- 用户要整理主区展示：排序、卸载、看某个 app 的详情。

不适用：任务已被现有领域工具覆盖（直接进对应领域，别绕商店）；要改框架源码（商店不做这件事）。

## 新任务判断流程（核心）

1. `appstore_catalog`（可带 query/tag）拉目录。**逐条读 `intro`**：intro 写明这个 app 能解决什么任务、边界在哪。
2. 匹配判断：任务关键词 ↔ intro/capabilities/tags。命中 → 进入安装；没有命中 → 明确告诉用户「商店里没有能解决该任务的 app」，不要硬装。
3. `appstore_detail {id}` 看完整简介、capabilities、tools、来源与安装后端，确认副作用范围（当前后端为 local-demo：不联网、不改主系统）。
4. `appstore_install {id}` 安装；返回 stages 与 record。安装是幂等保护：已装会报 ALREADY_INSTALLED，不要重试。
5. 验证：再 `appstore_detail {id}` 确认 `installed:true`；然后按该 app 的 skill/工具面继续原任务。
6. 任务结束若用户不再需要：`appstore_uninstall {id}`（先问用户，卸载是写动作）。

## 工具面

| 工具 | kind | 用途 |
| --- | --- | --- |
| appstore_catalog | read | 目录列表（query/tag/installedOnly 过滤） |
| appstore_detail | read | 单个 app 的完整简介与安装状态 |
| appstore_sources | read | 信息源/后端注册表与 realtime 标记 |
| appstore_install | write | 安装（本地 demo 后端模拟阶段进度） |
| appstore_uninstall | write | 卸载 |
| appstore_order | write | 主区展示排序（id 数组） |

HTTP 面同构：`/capyclaw/store/api/{status,catalog,app,state,install,uninstall,order,refresh}`，MCP 入口 `/capyclaw/store/mcp`。

## 依赖倒置与实时更新

目录来自 `CatalogSource` 注册表、安装走 `InstallBackend` 注册表（见 workbench/lib/sources.mjs）。
内置 `local-demo` 源读本地 catalog.json；`appstore_sources` 会列出每个源的 `realtime` 标记。
后期接入 npm/社区 registry 源（realtime:true）后，`appstore_refresh` + 商店 UI 轮询即变成实时更新，工具面与 UI 不变。
**不要**因为「现在是 demo」就拒绝判断流程：intro 判断逻辑与后端无关。

## 展示管理

- 主区「选择要做什么」网格与商店共用同一份 installed 列表与 order。
- 拖动排序 → `appstore_order {order:[ids]}`；卸载 → 网格卡片消失。
- 详情卡内容＝catalog 的 intro/capabilities/tools/author/license/version。

## 边界

- 不联网下载（当前后端）；不修改框架源码；不替用户决定卸载。
- 安装失败报 NO_BACKEND/NOT_FOUND 时如实上报，不要伪造成功。