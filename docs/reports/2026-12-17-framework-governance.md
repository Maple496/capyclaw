# 框架代码治理记录（2026-12-17）

对应审查：[2026-12-17-framework-stability-review.md](2026-12-17-framework-stability-review.md)。
目标：按审查结论治理框架仓的稳定性、性能、单一真源与单一职责，并让门禁/测试真实覆盖当前仓库。

## 一、已完成

### 构建、门禁、发布与测试覆盖（P0）

- **CI 改为当前框架流水线**：`.github/workflows/ci.yml` 不再调用已删除的套件脚本；改为
  `npm ci → assemble:framework → npm run check → test:all:report`（跨三 OS），补 `permissions: contents: read`，
  失败上传 `dist/test-all/` 日志；保留跨机可复现 job。
- **拼装指纹覆盖完整依赖闭包**：`tooling/build/assemble-framework.mjs` 的 `sourceHash` 从
  12 个成员扩展到 21 个本地包（成员依赖闭包）；`--check` 额外校验闭包内每个包的版本与文件内容。
- **产物闸改查框架产物**（不再扫已不存在的 `artifacts/suites`）：
  - `scripts/checks/check-component-versions.mjs` 校验 `artifacts/framework/package/node_modules/@capyclaw`，
    缺产物直接红；并把根 `package.json` 的 `@capyclaw/framework` 依赖纳入范围校验（版本更新为 `^0.1.11`）。
  - `tooling/build/check-image-admission.mjs` 增加 `artifact:framework` 副本检查，缺产物红；
    `package.json` 的 `check:image-admission` 改为 `--shipped-only`（全量 profile 检查不再混入仓库门禁）。
  - `scripts/checks/check-duplicate-helpers.mjs` 的产物源码缺口检查改为核对框架产物闭包。
- **元数据单一来源**：`check-layers` 的禁止根/运行期根改为读 `meta/architecture.json`；
  `check-foundation-only` 的阶段改为读 `meta/architecture.json`，删除 `foundation.allowlist.json` 的重复 phase；
  `architecture.json` 显式声明 `rules.externalApps=true`，L3 不存在时通过、残留 `layers/l3-suites` 则判红。
- **发布前置**：`scripts/release/release-framework.mjs` 默认要求工作区干净（`--allow-dirty` 供调试），
  拼装/漂移检查后执行 `npm run check` 全量门禁；`npm view` 非 404 失败不再被当真「版本不存在」。
- **测试清单真实覆盖**：`check:test-manifest` 现在同时检查 `scripts/test/*.test.mjs`；
  `test:all` 纳入 `test:stability`、`runtime-drift` 测试与 `caption-map / plugin-drop / skin-clean`
   三个包的测试；三者补上 `scripts.test`。
- **重写 `scripts/test/framework-resources.test.mjs`**：改测源码 `suite-kit/src/workbench.mjs`（不再依赖已迁出的
  套件产物），新增「正常 stop() 回收 store/assetStore/app 且幂等」用例；原有 7 个 skip 消失。
- **清理残留**：删除 `tooling/scripts/`（旧构建/旧产物检查脚本）；`scripts/bootstrap.mjs` 与 `scripts/README.md`
  改用当前真实命令；validator 版本表改为从 `layers/**/package.json` 现读（独立运行有 fallback，测试改为精确断言）；
  删除 `meta/plugin-contracts.json` 中重复的 `@capyclaw/portal` 退役条目。

### 进程与代理可靠性（P0）

- `start-safe.mjs`：端口从 `DSH_UP_PORT`/`DSH_PROXY_PORT` 同源推导；Windows 改为解析 `netstat` 行（修子串误匹配）；
  强杀前校验命令行身份（dsh / auth-proxy），无法确认则拒绝并报可操作错误；`DSH_TRUST_PORT_HOLDER=1` 为显式豁免。
- `single-instance.mjs`：改为 `open('wx')` 原子锁 + token + fsync；退出只删自己的 token；空/损坏锁给宽限窗口，
  不再 TOCTOU 或误删接管者锁。
- `auth-proxy.mjs`：锁获取移到 spawn 之前；上游超时改为**空闲超时**（不再 120s 总时限截断流式响应）；
  正常响应结束不销毁上游 keep-alive 连接；WebSocket 双向 close + 空闲超时；stdout 行缓冲捕获/脱敏 token；
  `exchange()` 单飞。
- `process-manager.mjs`：PID 记录附带命令行，清理前比对身份，不一致跳过；`portal-darwin.mjs` 用
  `--user-data-dir=...` 校验窗口进程归属后才 focus/close。

### L0 热路径与生命周期

- `session-state.mjs`：按文件 `(mtime,size)` 缓存解析结果；`mutate` 改浅拷贝；新增写版本号 `version()`；
  `claimSessionMode` 增加「已确认认领」内存缓存与同种类无写快速路径（重复写工具调用不再加锁/写盘）。
- `mode-gate.mjs`：未锁定判定按存储版本号缓存（fake store 无版本号则不缓存，避免误判刚被认领的会话）。
- `fs-lock.mjs`：`writeJsonAtomic` 不再先删目标文件，改为受限重试 rename，失败保留原文件。
- `journal-store.mjs`：唯一临时文件 + 原子写；损坏 JSON 隔离而不是静默覆盖。
- `loader.mjs`：displacing 重挂时允许新记录预占旧实例尚未释放的唯一接口 claim（旧 cleanup 只释放自己的 claim）。
- `spec.mjs`：能力等待定时器 `unref`，监听 dispose 取消等待，卸载后不再继续 mount。
- `subsystems/net.mjs`：listen 瞬时失败后允许同一 sharedHost 重试 listen，不再永久缓存 rejected promise。
- `editor/shadow.mjs`：launch 期间在 await 后检查 disposed/占位，及时关闭泄漏的 Chromium。
- 技能解析器收敛到 `@capyclaw/plugin-kit/skills/provider`（支持 BOM/块标量），foundation 的 `lib/skill/scan.mjs` 只做 re-export。
- `loadPortalFallback` 结果按进程缓存，避免每次工作台启动重复扫 profile。

### L1 驱动 / L2 库

- `service-host` 静态读缓存覆盖 key 时先扣旧字节数（修字节计数膨胀导致缓存永久失效）。
- `gateway` 注册表读取按文件戳缓存；写入改用 `writeJsonAtomic` 失败丢缓存。
- `editor-host` 缓存加 128MB 字节上限，gzip 改为有人要才压缩；`asset-service` 的 meta 缓存有界（4096），
  workspace `has()` 只查列表不读对象字节。
- `suite-kit/workbench.mjs`：正常 `stop()` 与启动失败路径统一回收 store/assetStore/app；stop 幂等。
- `suite-kit/manifest.mjs`：菱形依赖不再误报循环（递归栈 + 深度上限）；`versionSatisfies` 修正 0.x caret/tilde
  与预发布语义；新增 `test/manifest.test.mjs`。
- `service-broker/engine.mjs`：`staleConfig` 保留旧 specHash 到下次 up；刚拉起进程不因瞬时身份查询失败降级
  borrowed；Windows `taskkill` 改异步不阻塞事件循环；自愈/恢复放后台不拖住巡检（`_restarting` 防重入）；
  `shutdown` 等待巡检与在途 up；`_sweepTask` 可等待。
- `discovery.mjs`：锁文件 token 校验；空/半写锁给宽限窗口，不抢正在写的锁；释放只删自己的锁。
- `tool-host`：`createToolHost` 转发 `config.catalog`；catalog 启用时缺省 `deferSupported=true`（DSH 对不支持路由剥掉 defer），
  暴露 `setDeferSupport`；延迟工具面刷新改为待刷新 domain 集合，不再丢弃同一 tick 的第二个领域。
- `portal/lib/ledger.mjs`：按文件戳缓存 + 去除重复 read/parse；total 在截断后计算；写仍同步原子落盘。
- `portal-hud-host`：台账/注册表按文件戳缓存；`/state` 内容探针并行 + 在途去重；`/claim` 加同源校验。

### 文件中心（P0）

- 周期 GC：`createFileCenterCore` 启动即跑并每小时（可配`gcIntervalMs`，0 关闭）清理 tmp/软删条目，timer unref，dispose 清除。
- 安全：HTTP 写路径加同源（Origin）校验；`putUrl` 默认拒绝回环/私网/链路本地/元数据地址（含重定向逐跳校验，
  DNS 解析全量地址检查）；`putPath` 支持 `allowedPathRoots` 白名单；显式 `allowPrivateNetworks` 才放行内网 URL。
- 性能/正确性：大请求超限时不再 `destroy` 后无法回 413；GC 非法 JSON 不再被默认参数吞掉；幂等插入放进
  SQLite `BEGIN IMMEDIATE` 事务重查，防并发重复；blob 同长度复用前重算 sha；物化复制走临时文件+rename 原子落地
  并校验已存在文件 sha；`handle()` 不再吞掉未处理异常（记录并回 500）。
- 新增回归测试：`test/ingest-security.test.mjs`（SSRF 拒绝 / 显式放行 / 路径白名单）。

### L4 外壳与客户端

- `capyclaw-workbench`：HTTP 处理全路径 try/catch，同步锁超时回 500 不悬挂；workspace 补登记复用单拍已取的
  workspaces 列表（消除 O(N×M)）。
- 新增 `plugin-kit/test/session-state-cache.test.mjs`（重复认领不写盘、跨实例可见）。
- `session-keeper`：状态拉取加 8s `AbortSignal.timeout`，`.then/.catch` 检查 disposed；`post()` 返回 Promise，
  空白会话归档改为等待 close 确认成功后才执行（宿主拒绝/缺席不归档）。
- `session-tabs`：找不到挂载点（`mode==='none'`）时轮询退避到最长 5s。
- `chat-slot`：ResizeObserver 观察新列前先 unobserve 旧节点；`readServicePath` 支持点路径逐段解析
  （修 `layout.panelInfo` 拿不到）。
- `portal-hud`：`stageRegion` 选可见面积最大的 `[data-conversation-content]`；React 接管舞台时提前返回，
  不再做布局测量；700ms 兜底 tick 在 `document.hidden` 时跳过测量。

## 二、验证结果

- `npm run check`：**全链通过**（含拼装新鲜度 12 成员 + 21 包闭包、组件版本、图像准入框架副本、隐私、契约、
  层间依赖、测试清单等）。
- `npm run test:all:report`：**26/26 通过**；`test:stability` 46 项全过（0 跳过）。
- 新增/更新的回归测试全部通过：
  - `caps` 无直接测试变更；`plugin-kit` 82 项、`foundation` 251 项、`tool-host` 116 项、`suite-kit` 76 项、
  - `file-center` 25 项、`portal` 21 项、`portal-hud` 102 项、`portal-hud-host` 40 项、`workbench` 62 项、
  - `caption-map` 43 项、`plugin-drop` 7 项、`skin-clean` 9 项、`session-keeper` 65 条规则契约等。

## 三、仍留待后续的残余项（未在本轮强行改，避免破坏既有契约/测试）

1. 客户端结构性重复尚未彻底收敛：`chat-slot` 内嵌的 `KIT_FALLBACK` 仍保留（macOS 无 window-kit 时是必需回退）；
   多个包仍各自实现服务解析/面板判定；`portal-hud`/`caption-map` 的全页 MutationObserver 尚未合并成统一调度器；
   可见性协议常量仍为三份（有 parity 测试）。
2. `workbench/tab-store.mjs` 超过 500 个标签静默丢弃最早条目（现有 `tab-store.test.mjs` 明确断言该行为）与
   `running-tabs` 失败拍保留上一拍 `activity`（`running-tabs.test.mjs` 断言「失败拍不清空」）——两者与审查建议
   冲突但已被现有测试固化，需产品规则确认后再改，不宜单方面改动。
3. `service-broker` 的日志轮转仍只在 spawn 时检查：子进程持有已打开的 fd，运行中安全轮转需要改输出管道/轮转写入器。
4. `tool-host` catalog 缺省开启 defer 是依据「DSH 不支持会剥掉 deferLoading」的现有注释；尚未在真实 DSH 模型路由上
   端到端验证；driver 仍可用 `setDeferSupport(false)` 关闭。
5. `L0 caps.mjs` 与 `host/contract.mjs` 的方法清单仍双写（契约表需扩展多服务形状才能完全由单表驱动）；
   kernel 每次能力探测仍会重新校验 Host 契约（可后续加构造期缓存）。
6. `file-center` 大上传仍先整包进内存（上限 128MB 可配），未改流式落盘；HTTP `path` 入库默认仍允许本机路径
   （已加同源防护；如需更严可配置 `allowedPathRoots`）。
7. `gateway` 写路径仍是无跨进程锁的读-改-写（读已缓存、写已原子化，并发写仍可能丢更新）。
8. 仓库工作区同时存在其它会话留下的未提交改动（caption-map/session-tabs/session-keeper 等），本轮未回滚或合并它们，
   最终提交前需统一复核。
