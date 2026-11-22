# offline-ddr0 存储迁移方案

> 状态：**四阶段全部完成**（用户 2026-11-16 确认「全部执行」）。Phase 0 ✅ / Phase 1 ✅ / Phase 2 ✅ / Phase 3 ✅。
> 测试：offline-ddr0 70/70、work-store 34/34、foundation 105/106（唯一失败为存量沙箱限制，与本次改动无关，已 stash 对照证实）。
> 遗留：json 回滚开关保留一个发布周期后再删 JsonRepository/旧 store.mjs；前端画廊全链路手测待运行中宿主。
> 配套标准：`C/packages/capyclaw-work-store/STANDARD.md` v2 §9（V2-1…V2-6，已定稿）。
> 目标（用户原话，2026-11-16）：让插件后端「更高内聚低耦合，并且能够更稳定存储数据」，
> 通过更好的标准与抽象让存储组件更通用。本方案把 offline-ddr0 从「三套存储引擎并存」
> 收敛到 **work-store 唯一真源 + 三层薄适配**，并成为 work-store 的第二个标准适配者（第一个是 PPT）。

---

## 0. 现状与问题（评审结论摘要）

**三套引擎并存**（同一插件内）：
1. `lib/store.mjs`（643 行）：JSON 文件本地作品库（works.json + code/ + sessions/ + meta.json），自造 mkdir 锁、原子写、索引重建。
2. `lib/workstore.mjs`（409 行）：私开第二只读 SQLite 句柄读 work-store（绕过 `ctx.workStore` 服务注入），附带 `ws-idmap.json` 第三套 id 映射。
3. `mirror/`：打包快照（发行数据，**不是用户数据，本方案不动它**）。

**稳定性缺口**（按严重度）：
- `store.mjs:78-82` 拿锁超时 3s 后**放弃互斥直接执行** → 并发读改写丢更新。
- 多处非原子写：meta.json、sessions/<id>.json、code/<id>.js 直接 writeFileSync；persist 无 fsync 且**写失败仅 log 吞掉**。
- `remove` 先删文件后落索引 → 崩溃窗口产生「索引有条目但码已删」；reconcile 只补不删孤儿。
- inbox 无幂等键、无完成标记 → 重复入库 / 半截文件入库。
- `setInterval` 2s 轮询从不 clear；`wsSource.close()` 从不被调（http-router 忽略 routes() 返回值）→ 卸载泄漏。
- `store.mjs` 零自动化测试（稳定性宣称来自手工压测）。

**内聚问题**：wrapHtml/wrapSession 表现层模板混在存储层；store.buildItem 与 workstore.toItem 两份 ~45 字段 wire 映射重复维护；PATCHED_PATHS 与原子写工具各重复定义；listWorks({limit:500}) 静默截断。

## 1. 目标架构

```
plugin.mjs（装配层：路由分发、endpoint 发现、缓存协商 —— 不碰存储细节）
  ├─ lib/wire.mjs      唯一一份 ddr0 wire 映射（合并 buildItem + toItem）
  ├─ lib/render.mjs    work-v1 包装 / 会话查看器模板（移出存储层）
  ├─ lib/inbox.mjs     V2-6 摄入协议（完成标记 + 幂等键 + 单事务）
  └─ LocalWorkRepository（接口）
       ├─ Phase 0-1：JsonRepository（现 store.mjs 加固版）
       └─ Phase 2+：WorkStoreRepository（ctx.workStore，唯一真源）
work-store（通用底座，STANDARD v2）← 画廊桥与本地库共用同一服务句柄
mirror/（发行快照，只读，不动）
```

**不变量**：前端 wire 契约不变（数字 id 段 700000/900000 保留）、`exportAll` 导出格式不变、inbox 外部投递方式不变、mirror 与反代行为不变。前端 static/index.html 零改动。

## 2. 前置增量（两个 C 包的小改，均向后兼容）

### 2.1 foundation：http-router 传服务访问器
`C/packages/capyclaw-foundation/lib/adapters/http-router.mjs`：
- `routes(app, { spec, config, log, os, service })` 新增 `service(name)`，内部 `getService(context.ctx, name)`（lib/ctx-service.mjs 已有，跨隔离分支安全探测）。现有插件不传不用，零破坏。
- 同时修正：**routes() 返回函数时登记为 disposer**（dispose 时先 unmount 再调它）。现状返回值被忽略，是泄漏根因之一。
- 备选（若不想动 foundation）：offline-ddr0 加 `lifecycleHook({ onStop })` 做清理——Phase 0 先用这条，不依赖 foundation 改动；服务访问器则无替代，Phase 2 必需。

### 2.2 work-store 1.1.0（major 不变，assertServiceApi 兼容）
按 STANDARD v2 落地：`tx(fn)`、`purgeWork(id)`（+journal tombstone）、`getMeta/setMeta`（work_meta KV，供 highWater/idmap/迁移标志）、`listCheckpoints` 通用化、迁移执行器 + `synchronous=NORMAL`、SCHEMA_VERSION=2、conformance 测试套件。

## 3. 分阶段计划

### Phase 0 — 稳定性加固（不换引擎，JSON 库先变安全）✅ 已完成（39/39 测试绿）
改 `B/official/capyclaw-offline-ddr0/lib/store.mjs` + `plugin.mjs`：
1. **锁 fail-closed**：删除「超时后无锁执行」兜底；锁内放 pid 令牌，stale 判定 = 持有进程已死（`process.kill(pid,0)` 探测）或 mtime>30s；拿不到锁 → 抛 busy，API 回 503。
2. **统一原子写** `lib/atomic.mjs`：tmp + fsync + rename + 目录 fsync；meta/session/code/索引全走它；**写失败向上抛**，不再吞。
3. **remove 顺序反转**：先 persist 索引（真源），文件删除 best-effort；启动时索引健康则清扫孤儿码文件（索引为准），索引损坏才走 rebuildFromCode 兜底并告警。
4. **inbox 协议**：只读无 `.part` 后缀文件；sha256 幂等台账（Phase 0 用原子写的 ledger 文件，Phase 2 并入 work_journal）；入库成功才 rename done/，rename 失败记台账防重复。
5. **生命周期**：加 `lifecycleHook({ onStop })` → clearInterval + wsSource.close()（不依赖 foundation 改动）。
6. **补测试** `test/store.test.mjs`：并发入库（多 worker）、锁竞争 fail-closed、写失败注入、remove 崩溃序、inbox 半截/重复投递、export/import 往返、索引重建。
- 验收：现有 19 条测试 + 新增 store 20 条全绿（39/39）；4 进程×10 并发入库自动化回归无丢失。

### Phase 1 — 抽层去重（仍是 JSON 引擎，接口先行）✅ 已完成（47/47 测试绿）
1. `lib/wire.mjs`：合并两份 ~45 字段映射为「共享骨架 `wireItem` + 各源差异 `localWire`/`workstoreWire`」（比单表 toWire 更直白：差异位显式可见，骨架只写一遍）。
2. `lib/render.mjs`：wrapHtml/wrapSession 模板整体搬出 store.mjs。
3. `lib/inbox.mjs`：Phase 0 摄入逻辑独立成模块（任何套件可复用）。
4. `PATCHED_PATHS` 单一定义（proxy.mjs 导出，mirror.mjs import）；原子写全仓只用 lib/atomic.mjs。
5. 定义 **LocalWorkRepository 接口**（add/update/addMessages/get/remove/code/versions/list/search/exportAll/importAll/readSession/count），JsonRepository 实现它；plugin.mjs 只依赖接口。
6. 画廊桥改分页取数（消除 500 静默截断）；mirror manifest 解析与 mirror.mjs 共用一个读取模块。
- 验收：wire 字段契约测试（test/layers.test.mjs 8 条）+ 全部 47 条测试绿；前端零改动。

### Phase 2 — 引擎切换（JSON → work-store，一次性迁移）✅ 已完成（64/64 测试绿）
依赖 §2 两个增量（均已落地：work-store 1.1.0 tx/purgeWork/getMeta/setMeta/findJournal/迁移执行器；foundation http-router service 访问器 + routes 返回值 disposer）。新增 `lib/workstore-repository.mjs`（WorkStoreRepository）与 `lib/migrate-json.mjs`（一次性迁移），装配决策集中在 `lib/repository.mjs` 的 `resolveLocalRepository()` 工厂（可独立单测）。数据映射：

| JSON 库 | work-store | 说明 |
| --- | --- | --- |
| works.json 条目 id=N | 显式 id `ddr0-local:<kind>:<N>`（kind=work\|session，**会话也用数字 N**） | suite=`ddr0-local`（区别于预装 suite=`ddr0`）。修订：原草案会话用 `<sessionId>` 自然键，但 sessionId 可空/可重会撞键，故统一用数字 N（v1 §1 允许显式 id 覆盖自然键） |
| wire 数字 id N（900000 段） | `meta.ddr0_id = N` | **前端 URL/收藏不变**；画廊桥 700000 段同理 |
| buildItem ~45 字段 | `meta.ddr0` = **完整 wire item**（localWire 产物）+ title/brief/tags/status=3 | 修订：list/get 直回 meta.ddr0，保证 exportAll 逐字节兼容。注意与预装件 meta.ddr0（原站字段）语义不同，靠 **suite 分流**（桥 listItems 过滤 suite=ddr0-local） |
| code/<id>.js（当前码） | state `doc.code`（≤256KB 内联，V2-5） | 超限走 @asset |
| <id>.v1…v(k-1).js | saveVersion 按序重建 → current_version=k | 版本号与指针对齐 |
| sessions/<id>.json | state `doc.session` | addMessages = tx(writeState)，render 层重生成查看器 |
| meta.json highWater | work_meta `ddr0.highWater` | id 永不回收语义不变 |
| ws-idmap.json {next,byWork,titles} | work_meta `ddr0.wsIdmap` | **第三套引擎消失** |
| inbox 幂等台账 | work_journal type:'ingest'（data.ingest_key，findJournal 字面匹配） | V2-6 |
| remove | purgeWork + tombstone | 磁盘真回收 |
| endpoint.json / themeSync | 不动 | 运行时发现文件 / 瞬态 UI 偏好，非存储 |

**迁移流程**（首次启动，routes() 装配期同步执行一次）：
1. 查 work_meta `ddr0.migrated`，已置位 → 跳过（幂等，重跑返回 already:true）。
2. 冷备 plugin-data/offline-ddr0 → `offline-ddr0.bak-<ts>`（整目录 cpSync；失败仅告警不阻塞）。
3. 逐件 `tx`：ensureWork（meta.ddr0=完整 wire item）+ writeState{title,code,session} + saveVersion 按序重建版本 + ingest 台账回填；已存在的 id 跳过；坏件跳过并报告（不阻塞整体）。
4. 搬 highWater（取 JSON highWater 与现存 maxN 的较大者）/wsIdmap → work_meta；置 `ddr0.migrated`。
5. 无需「暂停轮询」逻辑：迁移在 routes() 内、storePoll（setInterval）启动**之前**同步完成，装配期不存在并发投递。

**回滚**：配置 `storage: 'json' | 'workstore'`（缺省 workstore，env `DSH_OFFLINE_DDR0_STORAGE` 可覆盖）保留一个发布周期；JSON 目录迁移后原样保留只读。exportAll 格式不变保证跨版本/跨会话互通。预装 37 件（suite='ddr0'）与 works.db 现有数据**零改动**。
**配套**（实现修订）：
- offline-ddr0 `engines.node` 升 `>=22`；`requires` 加 `workStore.store@^1`（声明性）。
- **优雅降级而非硬失败**：foundation loader 只硬门禁 `os.*` requires，`workStore.store` 声明不保证加载序。故 workstore 模式服务不在场时 `resolveLocalRepository` log.error 明确告警 + 降级 JSON 库（迁移推迟到服务可用的下次启动，数据不丢），避免离线画廊整体不可用。
- 画廊桥生产路径注入共享服务（不自开句柄、close 不关共享服务）；独立自开句柄路径仅保留给 16 条旧测试。idmap 注入式落 work_meta `ddr0.wsIdmap`（首次把旧 ws-idmap.json 搬入，id 不重排）。
- 验收：迁移前后 exportAll 逐字节一致（除 exported_at）已自动化（test/workstore-repository.test.mjs）；契约 parity/跨引擎互通/回滚双向/装配三路（迁移/降级/回滚）共 17 条新测试，全量 64/64 绿。**前端画廊/详情/代码/会话/继续对话全链路手测待做**（需运行中的宿主）。

### Phase 3 — 定稿与通用化验收 ✅
1. ✅ STANDARD-v2-draft.md 已并入 STANDARD.md（v2 §9），work-store 升 0.2.0（API 1.1.0 / schema 2）；foundation 0.1.9、offline-ddr0 1.8.0 依赖联动。
2. ✅ conformance 套件全绿：底座 `C/packages/capyclaw-work-store/test/conformance.test.mjs`（11 条，V2-1…V2-6 引擎级验收，含迁移失败注入/PRAGMA/截断/幂等原语）；第二适配者 `test/conformance.test.mjs`（6 条，源码扫描/事务不变量/purge tombstone/inbox 恰好一次/exportAll 形状）。work-store 34/34、offline-ddr0 70/70。
3. ⏳ 回滚窗口结束后删 JsonRepository 与旧 store.mjs（保留 export 兼容适配器）——**留待下一发布周期**，本周期保留 json 回滚开关。
4. ✅ README 更新存储架构章节；全部测试（插件 70 + work-store 34 + foundation 增量回归）通过。

## 4. 风险与对策

| 风险 | 对策 |
| --- | --- |
| 迁移中途崩溃 | 单事务逐件 + 冷备 + migrated 标志幂等重跑 |
| 多会话并发写 | SQLite WAL + busy_timeout=5000（现网已验证）；迁移持锁 |
| writeState 用 doc.title 覆写目录标题 | 迁移与写入显式传 title（已核实的实现行为） |
| foundation 改动影响其他插件 | 纯增量（service 访问器 + 返回值 disposer），现有插件不传不用；adapters 测试回归 |
| Node 18 用户 | DSH 本身要求 ≥22，engines 声明对齐即可 |
| 500 件截断遗留 | Phase 1 分页修复，total 显式返回 |
| 发布协调（link: 开发依赖 vs 正式 bundle） | dev profile 即时生效；正式发布需 foundation/work-store/offline-ddr0 三包版本联动 |

## 5. 不做的事（边界）

- mirror/ 快照与 capture/preinstall 脚本不动（发行数据）。
- 前端 static/index.html、client.js、postMessage 桥不动。
- themeSync 瞬态偏好、endpoint.json 发现协议不动。
- 不引入新第三方依赖（node:sqlite 零依赖原则不变）。

## 6. 交付顺序与确认点

Phase 0 → 1 → 2 → 3 顺序执行，每阶段结束跑全量测试并汇报。用户已于 2026-11-16 确认「全部执行」，四阶段连续推进，不再逐阶段请示。