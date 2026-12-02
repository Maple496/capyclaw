# Browser Suite 优化量化报告

日期：2026-11-20 · 范围：`layers/l3-suites/browser`（引擎 / MCP 契约 / 工作台 UI）
方法：同一基准脚本 `.tmp/bench/bench.mjs` 分别跑「改前基线副本 `.tmp/bench/before`」与「改后 artifacts」，
真实无头 Chromium 引擎 + 本地静态夹具 `.tmp/bench/www/` + 本地 `slowSrv`（接受连接但永不响应，制造满超时导航）。
原始数据：`.tmp/bench/metrics_before.json` / `.tmp/bench/metrics_after.json`。

## 一、六项改善 before / after

| # | 指标 | before | after | 变化 |
|---|------|--------|-------|------|
| 1 | 标签标题 `status().tabs[].title` | `null`（只有 url） | `"基准标题页"`（= document.title） | 从无到有；UI 标签优先显示标题 |
| 2 | capabilities 报告体积 | 4458 B | 1631 B | **−63.4%**（默认紧凑；`detail:"full"` 保留全量） |
| 3a | 不可达域名导航报错 | 61 ms，裸 `page.goto: net::ERR_NAME_NOT_RESOLVED` | 106 ms，`[NAV_FAILED] …域名解析失败…` + 重试建议 | 错误可读、带错误码与人话提示 |
| 3b | 挂起主机导航报错 | 21053 ms，裸 `net::ERR_CONNECTION_TIMED_OUT` | 21070 ms，`[NAV_FAILED] …连接超时…` + 建议 | 耗时持平但不再抛内部 evaluate 崩溃、不留 chrome-error 残页 |
| 4 | 慢导航期间 `browser_tabs list` 延迟 | **38041 ms**（被全局串行链阻塞） | **6 ms** | **≈6340×  faster / −99.98%**；控制操作独立队列 |
| 4b | 同场景导航本身耗时 | 38842 ms | 30817 ms | −20.7%（不再被 settle/observe 崩溃拖尾） |
| 5 | 跨标签使用旧 ref 的报错 | `STALE_SNAPSHOT ref=e1 不在当前标签页最近的快照里`（误导） | `TAB_MISMATCH ref=e8 属于标签页 T1，但当前活动标签是 T2` + `select/tab=` 切回提示 | 报错可操作 |
| 5b | 同名按钮当前标签点击 | 成功 | 成功 | 证明「同名点不到」并非名字 bug（见下） |
| 6 | 失败时真实模态 dialog 次数 | 1（`alert()` 冻住工作台 JS） | 0 | 改内联 toast |
| 6b | 失败提示可见 / 轮询继续 | toast 不存在 / 轮询被冻停 | toast 可见 / 轮询继续 | 面板不再假死 |

> S6 的 `alertCalls=1` 是源码注释里的字样（`/* 替代 alert() … */`），非真实调用；以 `realDialogs` 为准（1→0）。

## 二、过程中发现并修复的额外真 bug

**跨标签 ref 静默撞号**：原实现每个标签的快照 ref 都从 `e1` 重新编号。切到别的标签后，旧 ref（如 `e3`）
会**静默命中新标签里同编号的另一个元素**——比报错更危险。修复：ref 改为全局单调编号
（`engine.mjs` `nextRefId`，takeSnapshot 接收后重映射并同步改写文本 `[ref=…]`），跨标签 ref 在当前
registry 查不到 → 明确 `TAB_MISMATCH`。这也解释了此前「同名按钮点 ref 报 0 匹配」的怪现象：
实为活动标签被并发切走（用户 GUI 面板与 AI 共用同一引擎）+ 每标签重编号叠加所致，并非同名定位 bug。

## 三、测试

- 回归全套 **88/88 通过**（ui-offline / relay / contract / host / engine / click-precision / engine-wall / governor / output）。
- 新增永久回归 `layers/l3-suites/browser/test/optimizations.test.mjs`（5 例）：标签标题 / 紧凑契约<2500B 且 full 保留描述 /
  NAV_FAILED 人话 / TAB_MISMATCH+当前标签可点 / UI 无真实 alert+有 toast。
- 基准 6 场景 before/after 各跑一遍（含 30s 满超时挂起导航），数据见上表与 json。

## 四、改动文件

- 引擎 `layers/l3-suites/browser/src/mcp/engine.mjs`：tabTitles 缓存、enqueueControl 控制队列、navFailure/isChromeErrorPage、
  navigate 错误分类与 chrome-error guard、tabsAction 走控制队列、resolveRef TAB_MISMATCH、ref 全局编号。
- 契约 `layers/l3-suites/browser/src/mcp/tools/capabilities/contract.mjs`：默认紧凑 + `detail:"full"`。
- UI `layers/l3-suites/browser/src/ui/{app.js,index.html,style.css}`：toast 取代 alert、标签显示标题。
- 测试 `layers/l3-suites/browser/test/optimizations.test.mjs`（新增）。

## 五、生效方式

- **UI**：已同步到运行中安装目录 `…\@capyclaw\browser-workbench\ui`，刷新 GUI 即生效（无需重启）。
- **引擎/契约**：改动在源码与 artifacts 已验证；要在用户 GUI 生效需重启 DSH（或升级插件）。未经同意不重启用户应用。
