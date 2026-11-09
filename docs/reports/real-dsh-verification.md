# 真实 dsh 验证报告

**日期**：2026-11-06
**运行时**：DeepSeek Harness 44.7.0（应用内 bundled runtime）/ Cordis 4.1
**方式**：浏览器操控真实 Web UI（IAB），不是 mock、不是单元测试
**隔离**：新建 `~/.dsh/profiles/realtest` profile，未改动 desktop / web 现有 profile

---

## 一、目的

验证「插件基于 foundation 接口开发」在**真实 dsh 进程**里成立，重点观察：

1. `cordis.patch.yml` 能否被 dsh 真正解析；
2. foundation 能否在真实 ctx 下激活并产出 `ctx.os`；
3. 迁移后的 skill 包能否注册、被模型看到、正文与契约注记能否送达；
4. 缺少内核行时是否按设计失败。

---

## 二、方法

```bash
# 1. 用本地 tarball 建隔离 profile（15 个包未发布，等价发布后形态）
cp -r ~/.dsh/profiles/web ~/.dsh/profiles/realtest
# package.json: bundles = dsh-base + dsh-web-app + foundation + 3 个 browser skill
pnpm install

# 2. 先验证配置组合（不启动）
dsh --profile realtest --dump-config

# 3. 启动真实 Web UI
dsh --profile realtest --port 0 --no-open
```

---

## 三、发现并修复的两个真实缺陷

这两个缺陷**在本地 e2e / 单元测试里全部是绿的**，只有真实 dsh 才暴露。

### 3.1 patch 不是合法 YAML

dsh 启动日志：

```
dsh: skipping profile bundle "@capyclaw/foundation":
  YAMLException: end of the stream or a document separator is expected (5:9)
dsh: skipping profile bundle "@capyclaw/browser-skill-browser":
  YAMLException: bad indentation of a mapping entry (4:13)
```

根因：

| 文件 | 问题 |
|---|---|
| `foundation/cordis.patch.yml` | 用了 `<!-- -->` HTML 注释，YAML 不认识 |
| 15 个 skill 包的 patch | `name: @capyclaw/...` 未加引号；`@` 是 YAML 保留指示符 |

修复：

- 生成器改为 `name: "${entry.name}"`；
- foundation 改用 `#` 注释；
- 新增 `scripts/checks/check-cordis-patches.mjs`，用真实 YAML 解析器校验全部 37 个 patch，
  接入 `npm run check`。修复后：`cordis patch 校验通过：37 个文件`。

### 3.2 读取未 inject 的服务被 Cordis Proxy 拦截

真实 dsh 启动日志：

```
capyclaw-foundation: Error: cannot get property "skills" without inject
  at detectCapabilities (lib/kernel.mjs:31)
browser-skill-*: pending (waiting for service: os)
```

根因：Cordis 的 `ctx` 是 Proxy，读取未在 `inject` 声明的服务会直接抛错。
内核在 `apply` 时探测能力表，用了普通对象访问 `ctx.skills`；测试里的 fake ctx 是普通对象，
所以永远测不出来。

修复：新增 `lib/ctx-service.mjs` 的 `getService(ctx, name)`，统一走 Cordis 官方
`ctx.get(name)`（读取服务但不要求 inject，未提供返回 undefined）；所有适配器与能力探测收口。
新增回归测试：用会抛错的 Proxy 模拟真实 Cordis，42 项单测全绿。

---

## 四、修复后的真实观测

### 4.1 内核激活

```
[foundation] ready（abi v1）
```

无 `did not activate`、无 pending。

### 4.2 插件面板（真实 UI）

插件页「已安装插件」列出并启用：

```
@capyclaw/browser-skill-api       v0.2.0   已启用
@capyclaw/browser-skill-browser   v0.2.0   已启用
@capyclaw/browser-skill-ops       v0.2.0   已启用
@capyclaw/foundation              v0.1.3   已启用
```

进入 `browser-skill-browser` 详情：`包含的组件：共 1 个 · 1 运行中`。

### 4.3 模型可见的技能

新建会话问：「请只列出你当前可用的技能名称」：

```
browser
browser-api
browser-ops
diagnose-windows-sandbox-acl   ← dsh 自带
```

### 4.4 正文与契约注记送达

让模型调用 `skill` 工具加载 `browser-api` 并引用正文最后一行，模型原样返回：

```
契约：Browser Workbench 1.0.0。动作前先调用 browser_capabilities；
工具缺失或 major 不一致时停止，并提示用户安装/升级 @capyclaw/browser-suite。
```

说明 provider 的 `get()`、frontmatter 解析、契约注记拼接全部在真实 dsh 中工作。

### 4.5 负向验证：没有内核行

`realtest-neg` profile 只装 skill 包、不装 foundation：

```
dsh: warning: 1 entry did not activate
browser-skill-browser: pending (waiting for service: os)
```

符合设计：插件不会静默降级，也不会假装工作。

---

## 五、结论

| 检查项 | 结果 |
|---|---|
| patch 被 dsh 解析 | ✅（修复后） |
| foundation 激活 / `ctx.os` | ✅ |
| skill provider 注册 | ✅ |
| 模型可见技能 | ✅ |
| 正文 + 契约注记 | ✅ |
| 缺内核行的失败行为 | ✅ pending / 不激活 |
| 真实 UI 操作 | ✅ 全流程浏览器操控完成 |

**2026-11 迁移后覆盖扩展**：`scripts/sandbox/dsh-probe.mjs` 已把
tool-provider / runtime-driver / http-router / ui-panel / host-event / service-provider / raw@1
全部放进隔离真实 dsh 探针；`npm run verify:delivery -- --with-dsh` 的 summary 中
`hostToolInvocation / skill / lifecycle / hostEvent / clientPanel / serviceProvider / raw /
osPlugins / osProc / ownServer / http / uiHttpServing / controlledChild / awaitedCleanup` 均为 true。
workbench 的业务 e2e 仍由 L3 覆盖，不等同于真实 Web UI 全流程。

---

## 六、Host 层重构后的复验（foundation 0.1.4）

为了让「换 agent 系统只换适配器」成立，内核已改为只依赖 Host 接口，
dsh 服务名全部收进 `lib/host/dsh.mjs`；`lib/host/memory.mjs` 作为非 dsh 宿主基线，
`test/host-conformance.test.mjs` 用同一批应用插件跑通（44 项单测全绿）。

重构后重新发布 0.1.4，并再次用真实 dsh 复验：

```
[foundation] ready（abi v1）
dsh web: http://127.0.0.1:5997/?token=…
```

插件面板与模型输出均未变化，模型仍列出：

```
browser / browser-api / browser-ops / diagnose-windows-sandbox-acl
```

说明 Host 层重构是纯内部调整，应用插件与真实 dsh 行为保持不变。

## 七、迁移完成后的真实 dsh 复验（2026-11）

`scripts/sandbox/dsh-probe.mjs` 现在覆盖：

- 六标准接口：skill-provider / tool-provider / runtime-driver / http-router / ui-panel / lifecycle-hook；
- 新增接口：host-event（真实 ctx.on + emit）、client-panel（真实 webserver/index-inject 注入）、
  service-provider（真实 ctx.provide + 撤销）、own-server（真实 loopback origin + 关闭）、
  raw@1（拿到真实 ctx + 释放）；
- 驱动层：6 个基建插件使用 `defineDriver`，在真实 dsh 中提供 serviceHost/toolHost/editorHost/serviceBroker；
- 原生工具执行、HTTP/UI 静态服务、broker 子进程与等待回收。

最近一次 `DSH_CLI=... npm run verify:delivery -- --with-dsh` 结果：**10/10 阶段通过**，
真实 dsh 激活 summary 中上述覆盖项全部为 `true`。full browser UI 与 LLM 仍不在该闸范围内。

## 八、复现

隔离 profile 保留在 `~/.dsh/profiles/realtest`（未发布包通过
`npm pack` 的 tarball 安装）。重新启动：

```bash
dsh --profile realtest --port 0
```

`--dump-config` 可在不启动的情况下检查 patch 组合与行顺序。
