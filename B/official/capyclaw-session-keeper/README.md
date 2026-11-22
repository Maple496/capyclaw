# @capyclaw/session-keeper

DSH Web shell 的**会话保活与心跳服务**——纯管理、零 UI。单一职责：对内只确保受管会话的保活与心跳判活，对外只暴露一个接口。

## 唯一对外接口：`ctx.sessionKeeper`
一个 cordis 服务，仅四个成员（无多余对外面）：
- `manage(id)`：显式纳入受管集合——清除关闭宽限、加入标签序、建立保活 retain、立即心跳。
- `unmanage(id)`：解除保活——移出受管集合、释放 retain、记关闭时间（5s 宽限窗内不自动重纳）、立即心跳。
- `subscribe(fn)`：订阅状态发布（内容签名去重，无变化不发布）；返回退订函数。
- `getState()`：读当前快照 `{phase, ids, auto, activeId, sessions, beatAt}`。
  - `phase`：宿主列表 `'pending' | 'ready'`。
  - `ids`：受管会话顺序（UI 标签序即此；仅 user 来源落盘）。
  - `auto[id]`：`true` = 心跳自动纳入（只活在内存、绝不落盘，刷新不还原）。
  - `activeId`：当前主会话（首个 `retainedBy.mainView > 0`）。
  - `sessions[id]`：`{title, running, updatedAt, status, awaiting, lastBeat}`；`status ∈ alive | stalled | missing`；`awaiting=true` 表示该会话挂着待用户应答的交互（UI 以红 ? 替代 spinner）。
  - `beatAt`：最近一次心跳时间戳。

## 对内职责（三件事：保活 / 心跳判活 / 归位收掉）
1. **保活**：对每个受管会话长期 `ctx.sessions.retain(id, {source:'sessionKeeper'})`——切走/关标签不释放，直到 `unmanage` 或插件卸载（卸载释放全部引用）。retain 会打开会话历史，保证受管会话不被宿主回收。
2. **心跳判活**：`setInterval` 5s 周期轮询 `ctx.sessions.list.getSnapshot()`（另订阅列表变化即时补拍）。每拍：
   - 首个 ready 拍 prune 持久化中已消失的 id（跨刷新自愈）；
   - 自动纳入 `running` 或 `retainedBy.mainView > 0` 的会话（关闭宽限窗 5s 内除外），标记 `auto[id]=true`——只存内存、绝不落盘；
   - 更新 `activeId`；
   - 判活：目录无 row ⇒ `missing`（受管集合保留，供 UI 淡化呈现）；`running` 且超过 120s 无进展 ⇒ `stalled`；否则 `alive`。进展时间戳 = max(row.updatedAt, 实时事件流 append/settle-assistant 到达时间)——流式思考/正文块也算进展，避免 durable 消息时间戳造成的误报停滞；binding/eventSource 缺席时降级为仅 updatedAt；
   - 等待：`ctx.uiSession.sessionStatus` 的 pendingInteraction 非空 ⇒ `awaiting=true`（与 status 独立）；uiSession 缺席时恒 false；
   - 内容签名去重后 `subscribe` 广播。
3. **归位收掉（仅 auto）**：auto 会话「不再运行 + 不是当前视图（mainView=0）+ 空闲超 `IDLE_DROP_MS`」自动移出受管集合并释放保活引用；空闲按最后活动 max(row.updatedAt, liveAt) 计，与判活一致。user 来源永不自动收；成为当前视图不会把 auto 升级为 user。

常量：`BEAT_MS=5000`、`STALL_MS=120000`、`CLOSED_TTL=5000`、`IDLE_DROP_MS=30000`。持久化键 `localStorage['capyclaw.sessionKeeper.v1']`（键名遗留），结构 `{v:3, ids}`、SCHEMA=3：只存 user 来源的 ids 顺序（auto 绝不落盘）；读到 v1/v2 旧结构整份丢弃（不做迁移），还原时重复 id 去重。

## 边界（不做什么）
不渲染任何 UI；不读 UI 状态；不取消/停止会话（停止是消费方的用户意图，经 `sessions.using(...).cancel()` 自行执行）；不新建会话；不碰 `uiWorkspace`。模块 `inject: ['sessions', 'uiSession']`（uiSession 缺席时 awaiting 降级恒 false），不 require 任何外部模块。

## 安装 / 回滚
- 安装：`plugin_manager install_bundle target=link:<本目录绝对路径>`（已写入 desktop profile）。
- 回滚：`plugin_manager set_plugin target=@capyclaw/session-keeper enabled=false`——卸载即释放全部保活引用、清心跳定时器、撤销服务；消费方（如 @capyclaw/session-tabs）因 `inject` 等待而缺席，不崩页。
- 消费方示例：`inject:['sessionKeeper']` 后 `ctx.sessionKeeper.getState()/subscribe(...)`。

## 验证边界
隔离浏览器无法通过宿主鉴权（root 401），故无运行截图；已做 JS 语法/manifest 校验。视觉/运行时确认请在已鉴权 GUI 刷新（Ctrl+R）。

逻辑回归：`node test/regression.cjs`（74 条断言全过）。vm 沙箱 + fake 定时器/`Date.now`，mock 宿主 `sessions.list`（createSnapshotStore 表面）/`retain`/`provide`/`binding`/`uiSession.sessionStatus`。覆盖：接口仅四成员、inject sessions+uiSession、5s 心跳、自动纳入与 retain source、active 跟随、发布去重、unmanage 释放+宽限窗+过窗重纳、manage 清宽限与幂等、missing/stalled/alive 三态、持久化（v3 只存 user、重复 ids 去重、v1/v2 整份丢弃）、卸载对称（释放/清定时器/撤服务/退订阅）与 dispose 后零副作用/幂等卸载、跨刷新 prune、awaiting 出现/清除/去重/缺席降级、实时事件流停滞判据（append/settle-assistant 计进展且立即回蓝、prepend/replace 不计）、事件流订阅随 unmanage/dispose 对称退订、auto 归位收掉（idle 按 max(updatedAt,liveAt)、成为视图不升级 user）。

设计来源（2026-11-20）：用户要求"单一职责：只负责管理会话，对外只暴露一个接口，对内只负责保活和心跳检测"；四项决策=拆独立 UI 插件 / 长期 retain 保活 / 周期轮询快照判活 / 单一 cordis 服务 `ctx.sessionKeeper`。
