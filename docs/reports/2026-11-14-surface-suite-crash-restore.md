# surface-suite 启动崩溃：根因、修复与端到端验收（2026-11-14）

> **后记（2026-11-15）**：@capyclaw/surface-suite 已整体并进 @capyclaw/portal-hud 0.2.0 ——
> 一个包、一份客户端文件、一次 pply，跨包的 window.__CAPYCLAW_* 握手全部删掉。
> 本文记的是合并**之前**「两个包各干一半」的状态；现在的结构与取舍见
> [2026-11-15-surface-merge.md](./2026-11-15-surface-merge.md)。

## 1. 故障现象

桌面端启动直接落到「应用无法启动或已意外停止」页：

```
web boot: 1 entry did not activate
@capyclaw/surface-suite: failed
```

崩溃日志：`%APPDATA%\@deepseek-ai\dsh-desktop\logs\crash-2026-11-13T17-23-00-438Z-web-boot.log`（同一分钟内连续两次）。

## 2. 根因

`@capyclaw/surface-suite` 的**浏览器半**（`layers/l4-shell/capyclaw-surface-suite/client/client.js`）在 `apply` 里直接调用 `ctx.slots.register(...)` 往 `shell.overlay` 挂载。该插件是第三方客户端条目，`apply` 跑在声明方 `@deepseek-ai/dsh-client-ui-layout` 把 `shell.overlay` 写进 root 的 children 表之前，此时插槽尚未声明，注册同步抛错：

```
slot "shell.overlay" is not declared (a parent entry's children table must declare it)
```

实测点在 `apply` 开头读过 `ctx.slots.spec('shell.overlay')`，返回 `null`。

而 DSH 的 web boot 审计把**任何一个未 active 的客户端条目**当成致命错误（`qZ` 里 `throw new Error('web boot: N entry did not activate')`），于是「可选浮层插件挂载失败」升级为**整个应用起不来**。

触发点是「启用这个插件」，不是后来那次「原生会话搬进浮窗」的改动：最初的 `1c5af77` 就已经是裸 `register`，`7efff07` 只是多注册了一条同类条目（order 93）。

对照：`@capyclaw/portal-hud` 用的是正确写法（`ctx.slots.inject(SLOT, () => ctx.slots.register(...))` + try/catch，`client/client.js:1271`），所以它不会拖垮启动。

## 3. 修复

`layers/l4-shell/capyclaw-surface-suite/client/client.js:464`：两条注册改成先 `ctx.slots.inject(SLOT, ...)` 等声明出现，登记随声明塌陷一起回收；外层 `try/catch` 兜底，插槽不可用时只让这块浮层缺席。

## 4. 复原崩溃前的 profile

安全模式那次重启（`01:23`）不只禁用了第三方插件，还**清掉了用户级 patch 层**：自定义模型供应商（`llm-pi-ai` 的 deepseek-t / dmx / lingmou / claude）、`ui-theme` 字号、`image-gen`、`ddr0-account`、两条 ppt 技能开关。

已复原 `~/.dsh/profiles/desktop`：

| 文件 | 动作 |
| --- | --- |
| `cordis.patch.yml` | 用 `cordis.patch.yml.bak-1794590586341`（崩溃前 77 行）覆盖 |
| `package.json` | `dsh.profile.bundles` 复原为历史启用集合（见下），dependencies 未动 |
| 备份 | `cordis.patch.yml.bak-safe-mode-1794592113092`、`package.json.bak-safe-mode-1794592113092` |

`dsh.profile.bundles`（顺序按首次启用时间）：

```
@deepseek-ai/dsh-base, @deepseek-ai/dsh-web-app,
@capyclaw/core, @capyclaw/ppt-suite, @capyclaw/skin-clean, billion-context,
@capyclaw/portal-hud, @capyclaw/chatbox-suite, @capyclaw/surface-suite,
@capyclaw/state-service, @local/dsh-plugin-zspace-nas
```

启用集合来自 plugin-operations 日志（`%APPDATA%\@deepseek-ai\dsh-desktop\plugin-operations\operations.jsonl` 的最新一次 settled 状态），被禁用的 `my-works`、`gateway`、`publisher`、`ddr0-account`、`im`、`guizang-design`、`univer-office`、`dshmarket`、`plugin-drop` 保持禁用。

## 5. 验收（隔离实例 + 真实浏览器）

方法：用安装包自带 CLI（`resources\runtime\cli\bin\dsh.cmd`）+ 独立 `DSH_HOME` 启动，`node_modules` 以 junction 镜像真实 profile（镜像后 229 个包全部可 `import`），再用 Playwright Chromium 打开真实页面。

- 客户端条目数量级与顺序与桌面端一致；`desktop` 这个名字被 CLI 保留，故用 `deskcopy`/`restored`/`finalcheck` 三个同名不同名的副本，并用 `--patch` 补上 `profileContext.name === 'desktop'` 的两处开关。
- 隔离运行前后对真实 profile 41 个文件做 SHA-256 比对：**完全一致**（隔离启动不会写回真实 profile）。
- 最后一次闸口用的 `finalcheck` profile 是**从磁盘上的真实 `package.json` / `cordis.patch.yml` 机械复制**出来的。

主机侧启动输出：`foundation / tool-host / service-host / asset-service / editor-host / state-service / ppt-workbench` 全部 ready，**无 `did not activate`、无 `failed to import`**。

两套断言已固化成可重跑脚本：

```bash
node scripts/e2e/client-boot-probe.mjs "http://127.0.0.1:<port>/?token=<token>"
node scripts/e2e/native-chat-probe.mjs "http://127.0.0.1:<port>/?token=<token>"
```

交付版脚本在「从真实 profile 文件机械复制出来的新实例」上复跑：**13/13 + 12/12**。

浏览器侧 25 项断言全绿：

| 组 | 断言 |
| --- | --- |
| 启动（5） | 无 web boot 失败页、壳层渲染、surface 客户端 API 存在、portal-hud 浮标存在、启动期控制台零错误 |
| 路由（4） | `/capyclaw/surface/api/list`、`/__portal_hud__/state`、`/capyclaw/ppt/`、`/capyclaw/chatbox/` 均 200 |
| surface 主窗（4） | 铺开、内嵌 `?surface=main` iframe、收回、目录刷新 |
| PPT（1） | `/capyclaw/ppt/` 页面可渲染（PPTist + 空稿件态） |
| 原生浮窗（12） | open/isOpen/fixed 钉住/手柄出现/拖动后几何落盘/close 还原/toggle 往返/控制台干净 |

## 6. 已知非阻塞项

1. **PPT 工作台空稿件时的 4 条 console error**（`reading 'id' / 'background' / 'elements'`）。单独打开 `/capyclaw/ppt/` 也复现，与 surface-suite 无关，页面渲染正常；属于 PPT app 空态健壮性问题，本次未改。
2. **两条 patch 警告**：`entry "image-gen" not found`、`entry "ddr0-account" not found`。前者指向已卸载的 `dsh-image-gen`，后者指向当前禁用的 `ddr0-account`。都是崩溃前就存在的行，非致命（`--dump-config` exit 0）。保留是为了「一旦重装/重新启用就生效」；要清掉噪音可删这两段。

## 7. 生效方式

profile 与插件源码都改在磁盘上，**需要重启桌面端**（界面里的「重启」，或退出后重开）。重启前不要在插件面板里点任何开关 —— 运行中的实例会用它内存里的安全模式状态覆盖刚复原的文件。
