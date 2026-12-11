# Setup Wizard 模板：扫描 → 同意 → 进度

把 Capyclaw 环境装配向导验证过的「**扫描 → 用户同意 → 逐项进度**」模式沉淀成可复用骨架。
任何需要"先看清要改什么、让用户拍板、再实时显示改到哪一步"的 DSH 插件（环境装配、批量迁移、
依赖升级、清理卸载……）都可以直接套用这套结构，而不必重新发明同意绑定与进度语义。

> 来源：环境管理器 `capyclaw`（2026-12-10 已从本仓与框架移除；原位于 `layers/l4-shell/capyclaw` 的
> `lib/jobs.mjs` + `index.js` 的 `wizardHandler` + `client/client.js`）。
> 该实现已通过真实 Cordis E2E（含真实联网 install→upgrade→remove）与 54 项单测。

## 为什么是这三段

| 阶段 | 用户看到 | 服务端保证 |
| --- | --- | --- |
| 扫描 scan | "正在扫描环境…" | 只读，产出 plan，绝不改 profile |
| 同意 consent | 弹窗列出"要装什么 / 要改什么 / 要卸什么"，逐项可勾选 | **apply 必须携带一个已完成的 scanId**（服务端绑定，前端无法跳过） |
| 进度 progress | "正在下载/安装 X，进度 N%" | 逐项 state/phase，percent 单调到 100，可取消 |

核心安全不变量（照抄即可，别削弱）：

1. **同意是用户专属动作。** 同意只能由 GUI 里用户点击触发；agent 工具路径要改 profile 必须显式
   `apply=true`，不能替用户同意。
2. **同意绑定在服务端。** `startApply({scanId})` 校验该 scan 已 `done` 且有 plan，否则拒绝。
   前端拿不到一个"凭空 apply"的入口。
3. **预览默认只读。** 扫描/预览不写盘；任何变更都先备份 profile 的 `package.json`。
4. **本地开发依赖神圣不可侵犯。** `link:`/`file:`/路径依赖永远 `keep`，即使允许版本变更也不覆盖、不卸载。
5. **诚实进度。** 一次 `installBundle` 是一个 await，下载+安装合并成一个真实阶段，不伪造细分百分比；
   percent 在完成前封顶 99，全部结束才 100。失败逐项报 `error`，不静默吞。
6. **单飞。** 同一时刻只允许一个 apply 在跑（`isRunning()` 守卫）。

## 文件

- `jobs.mjs` — 通用内存 job 引擎（回调式，与具体业务解耦）。直接复制。
- `routes.mjs` — 通用向导 HTTP 路由工厂 `createWizardRoutes(...)`。把业务注入点参数化。
- `wizard-client.js` — React 客户端骨架（`shell.overlay` 浮层 +  composer dock 入口），三段状态机。
- `wiring.example.json` — `package.json` 的 `dsh.client` / exports / files 片段与 cordis patch 接线示例。

## 接线四步

1. **Host 服务方法只写一份。** 扫描/应用逻辑实现成 Host 方法；agent 工具与 GUI 路由都调它
   （见 dsh-doc `user-actions.md`：一个操作两个调用方）。
2. **挂 job 引擎。** `createJobEngine({ runScan, runApply, cancelInstall })`：
   - `runScan(opts)` → 返回 plan（`{actions:[{name,action,...}], manifest:{bundles:[...]}}`）。
   - `runApply(plan, {onProgress, requestId, allowVersionChange})` → 逐项执行，调
     `onProgress({name, action, state:'running'|'done'|'failed', phase, application, error})`，返回 `[{ok, application}]`。
   - `cancelInstall(requestId)` → 转调原生 `pluginManager.cancelInstall`。
3. **挂路由（可选服务）。** 用 `ctx.inject(['webServer'], ...)` 或跨分支 `findWebServer(ctx)` 拿到
   webServer，`register({kind:'prefix', path:prefix, handler:createWizardRoutes(...)})`。
   **没有 webServer 的纯工具 profile 也要能注册工具**——路由是可选增强，不是硬依赖。
   桌面端 webServer 在另一 Cordis 隔离分支，`ctx.get('webServer')` 恒为 undefined，需扫
   `ctx.root.store`（见 capyclaw `index.js` 的 `findWebServer`）。
4. **挂客户端。** `dsh.client {platform:'web', immediately:true}` + `./client` 导出；客户端工厂
   `window.__ModuleLoader__.load(...)` 注册 `shell.overlay` 浮层与 composer dock 入口。
   用 `--dsw-alias-*` 主题变量、自有 CSS 前缀；Modal 保留焦点与 Escape 处理；不要 require
   `@deepseek-ai/dsh-client-ui-primitives`（复制 markup/行为并改前缀）。

## 路由契约（前端按这个 polling）

```
GET  {prefix}state            → {ok, platform, onboarded, running, jobs:[{id,kind,status,percent}]}
POST {prefix}scan   {manifestPath?, platform?} → {ok, job}        # job.kind='scan'
GET  {prefix}jobs/<id>        → {ok, job}                          # 轮询直到 status done/failed
POST {prefix}apply  {scanId, allowVersionChange?, exclude?} → {ok, job}  # job.kind='apply'
POST {prefix}cancel {jobId}   → {ok, result}
POST {prefix}dismiss          → {ok}                               # 标记本 profile 已处理
```

apply 的 `exclude:[name]` 让用户在同意弹窗里逐项取消勾选；引擎把被排除项过滤成 `keep`。

## 一次性自动弹出

Host 在 profile 目录写一个 onboarding 标记文件（如 `.capyclaw-environment.json`）。
客户端首屏 `GET state` 见 `onboarded:false` 就自动展开向导；用户同意/忽略后 `POST apply|dismiss`
落标记，之后不再自动弹，但 dock 入口随时可重开。

## 验证清单（交付前）

- [ ] 单测：预览只读、同意绑定（无 scanId 拒绝）、本地依赖不被覆盖、失败逐项上报、单飞守卫。
- [ ] 真实 Cordis E2E：插件激活 + 工具注册 + 路由 HTTP 往返（无 webServer 时用契约 shim 起真实 loopback HTTP）。
- [ ] 涉及真实安装/升级/卸载时，补隔离 `DSH_HOME` 的联网 E2E（**绝不碰用户真实 profile**）。
- [ ] 独立安装包校验（解压后可加载/启动）。
- [ ] 诚实声明：无头环境无法目视桌面 GUI 像素渲染时，明说"逻辑/传输/注册已证，GUI 渲染待用户安装后可见"。
