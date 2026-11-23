# 作品持久化标准（Work Store Standard）v2

> 适用范围：capyclaw 所有套件（PPT、SVG、offline-ddr0、以及未来的任何生成物）。
> 实现：`@capyclaw/work-store`（`ctx.workStore`，API `1.2.0`，schema `3`）。
> 参考：ddr0 平台的生产架构（PostgreSQL 存结构化 + 内容寻址对象存储存字节），本是其**本地单机版**。
>
> **v2 状态：已定稿**（2026-11-17，由 `STANDARD-v2-draft.md` 并入；起草背景是 offline-ddr0 后端评审）。
> v1 的两条原则与作品模型继续有效；v2 在其上补六条**可验收**的强制条款（V2-1…V2-6，见 §9），
> 并给出消费方分层规范（附录 A）。conformance 套件：`test/conformance.test.mjs`（底座）与
> `B/official/capyclaw-offline-ddr0/test/conformance.test.mjs`（第二适配者）。

## 0. 两条不可让步的原则

1. **结构化进数据库，非结构化只存引用。** 作品的正文（deck JSON、稿件、配置）落 SQLite；
   图片/音视频等字节**从不进数据库**，落内容寻址 blob 仓，正文里只写 `@asset/<sha256>`。
2. **单一真源、低耦合。** 一个作品只有一个权威存储（work-store）；字节仓委托给
   `@capyclaw/asset-service`（`ctx.assets`），work-store 不自己造 blob 仓。套件之间不互相 import，
   都只依赖底座。**v2 把本原则从「表述」升级为「强制 + 验收」（V2-1）。**

## 1. 作品（Work）模型与分类

一个 Work = 某套件产出的一件作品，可绑定一个 DSH 会话，带不可变版本历史与内容寻址引用。

分类维度（也是前端浏览的骨架）：

| 维度 | 字段 | 含义 |
|---|---|---|
| 套件 | `suite` | `ppt` / `svg` / `ddr0` / `ddr0-local` / …（谁产出的） |
| 类型 | `kind` | `deck` / `manuscript` / `drawing` / `work` / `session` / …（产物形态） |
| 会话 | `session_id` | DSH 会话 id（可空：独立/MCP 产物） |
| 标签 | `tags` | JSON 数组，**首标签 = 频道**（沿用 ddr0 约定） |
| 状态 | `status` | `0` 隐藏 / `1` 正常 / `3` 精选（对齐 ddr0） |

目录字段：`title`、`brief`（短描述）、`cover_asset`（缩略图 blob 引用）、`current_version`（指针）、
`meta`（套件自定义 JSON）、`created_at`/`updated_at`/`deleted_at`（软删）。

**自然键**：`id = <suite>:<kind>:<session_id|_>`。同一 suite+kind+session 幂等映射到同一作品
（`ensureWork` 重复调用不新建）。也可显式传 `id` 覆盖。
> 显式 id 的典型用法（offline-ddr0）：本地库会话/作品统一用 `ddr0-local:<kind>:<N>`（N 为数字，
> 900000 段），**不用 sessionId 作自然键**——sessionId 可空/可重会撞键。数字 N 同时冗余存
> `meta.ddr0_id`，前端 URL/收藏不变。

## 2. 存储分层（SQLite，`node:sqlite`，WAL）

零第三方依赖、零原生编译（DSH 自带 Node ≥ 22 内置 `node:sqlite`）。WAL 自带崩溃安全，
替代文件后端的 `tmp+rename+fsync`。默认库文件 `$DSH_HOME/works/works.db`。

| 表 | 对应旧文件 | 语义 |
|---|---|---|
| `works` | —（新增目录） | 元数据 + 分类 + `current_version` 指针，**不存正文**（listing 快） |
| `work_state` | `deck.json` | 当前活状态，原地更新（`writeState`） |
| `work_versions` | —（新增） | 不可变历史快照；回滚 = 挪 `current_version` 指针，历史不改 |
| `work_journal` | `journal.jsonl` | append-only 事件流（含摄入幂等台账 `type:'ingest'`、硬删 tombstone `type:'purge'`） |
| `work_checkpoints` | `checkpoints/*.json` | 命名里程碑（**通用形状**，不解析 payload，V2-5） |
| `work_assets` | —（新增） | 作品 → blob 引用索引（供 GC 与前端） |
| `work_meta` | —（新增） | KV：`schema_version` + 消费方元数据（highWater/idmap/迁移标志，`getMeta/setMeta`） |

版本快照带 `payload_sha256`（内容哈希，防篡改可查证，对齐 ddr0 `work_versions.sha256`）。

**durability 与 schema 演进（V2-3）**：`openWorkDb` 显式 `journal_mode=WAL`、`synchronous=NORMAL`、
`busy_timeout=5000`、`foreign_keys=ON`；`work_meta.schema_version` 配**迁移执行器**
（`MIGRATIONS=[{from,to,up(db)}]` 有序链，单事务补齐，失败回滚并拒绝开库），任何迁移前自动冷备
`works.db.bak-<旧schema>-<ts>`。当前 `SCHEMA_VERSION=2`（1→2：journal 按 type 索引，摄入台账查找路径）。

## 3. 引用语法（blob 标准）

- 规范引用：`@asset/<sha256>`（64 位十六进制）。
- 历史别名：`@media/<sha>`（PPT 旧稿件）一视同仁解析，新写入一律用 `@asset`。
- 读取展开：`@asset/<sha>` / `@media/<sha>` → `<urlBase>/assets/<sha>`（`resolveRefs`，纯函数返回副本）。
- 写入闸：内联 `data:<mime>;base64,…` 超过阈值（默认 2KB）抽进 blob 仓换 `@asset/<sha>`
  （`extractDataUris(value, putAsset)`）。**永远不要把 base64 粘进正文。**
- **内联上限（V2-5）**：结构化文本（代码字符串、会话 JSON）单件 ≤ **256KB** 允许内联进
  state/version payload；超过或二进制一律 `@asset/<sha256>`。阈值是契约，消费方不得自定。
- 字节仓：`ctx.assets`（`createFileAssetStore`），key = `<sha256>`，读时复核 hash 防篡改，
  `/assets/<id>` 带 immutable 缓存 + 防 XSS content-type。换后端（本地 → COS/S3）= 改配置 + 搬对象，
  DB 与业务面零改动（key 后端中立）。

## 4. 服务 API（`ctx.workStore`）

走仓库现成惯例：`defineDriver`（`@capyclaw/foundation/abi`）+ `createServiceApi('workStore','1.2.0')`。
消费方用 `assertServiceApi(ctx.workStore, { name:'workStore', major:1 })` 校验兼容（major 不变，新增能力向后兼容）。

```
ensureWork({suite,kind,sessionId?,id?,title?,brief?,tags?,status?,coverAsset?,meta?}) → work
getWork(id) → work | null
updateWork(id, {title?,brief?,tags?,status?,coverAsset?,meta?}) → work
deleteWork(id) → {id,deletedAt}            # 软删
purgeWork(id) → {id,purgedAt}              # 硬删（FK 级联）+ journal tombstone（V2-5）
writeState(id, doc) → {seq,updatedAt}      # 原地更新当前状态（title 取 doc.title）
readState(id) → doc | null
getDocument(id, documentKey?) → 领域产物 | 整份状态
saveVersion(id, payload, {note?}) → {version,sha256,createdAt}   # 插版本+挪指针，单事务
listVersions(id) / getVersion(id,n)
rollback(id, n) → work                     # 挪指针 + 恢复状态，单事务，不生成新版本
listWorks({suite?,kind?,sessionId?,status?,tag?,query?,sort?,limit?,offset?,includeDeleted?})
                                           → {items,total,limit,offset}   # total=全量计数（V2-5）
stats() → {total,bySuite,byKind}           # 仪表盘
appendJournal(id,event) / journalTail(id,limit)
findJournal(type, needle, limit?) → [{workId,...data,ts}]   # instr 字面匹配（摄入台账去重，V2-6）
writeCheckpoint(id,name,payload) / readCheckpoint(id,name)
listCheckpoints(id,{project?}) → [{name,ts,createdAt,size,meta,...}]  # 通用形状，不解析 payload（V2-5）；
                                           # project(payload,base)→扩展字段，由套件适配层显式声明（如 PPT slides）
getMeta(key, fallback?) / setMeta(key, value)                # work_meta KV（V2-3 配套）
listAssets(id) → [{assetId,role}]
tx(fn) → fn(api)                           # 单事务组合写（BEGIN IMMEDIATE，异常 ROLLBACK，禁嵌套，V2-2）
backendFor({suite,kind,sessionId,initialDoc?,documentKey?,transform?,project?}) → FileStateBackend 同接口
                                           # project：checkpoint 列表的套件投影（形状声明），透传 listCheckpoints
routes({basePath?}) → HTTP handler         # 前端浏览接口
flush() / close()
```

**事务语义（V2-2）**：`tx(fn)` 内 `fn` 收到与外层同形的写 API；任何「目录 + 状态 + 版本」组合写
（典型：入库一件 = ensureWork + writeState + saveVersion）**必须**在一个 `tx` 内。`saveVersion`/`rollback`
自身即单事务，且可加入外层 `tx`。崩溃恢复：WAL 保证已 COMMIT 不丢、未 COMMIT 整体不可见。

## 5. 后端契约（套件接入点）

`backendFor()` 返回的对象实现 `@capyclaw/document-workbench` 的 `FileStateBackend` 同接口：
`readState / writeState / flush / appendJournal / journalTail / writeCheckpoint / readCheckpoint / listCheckpoints`
（+ 属性 `dir/file/journalFile/checkpointDir/initialDoc/lastStateError`）。

`DocumentSession` 只通过这组方法（全可选链）访问持久化 ⇒ **换后端上层零改**：
`new DocumentSession({ backend: ctx.workStore.backendFor({...}) })` 即可。
文件专属旋钮（`fsyncEvery`/`journalMaxBytes`/tmp+rename）自然退役。

刻意不 import document-workbench：底座只依赖 plugin-kit/foundation，接口形状对齐即可，谁消费谁适配。

## 6. 前端查询面（预留）

`routes({basePath:'/works'})` 暴露只读浏览接口（写走服务 API，另给 rollback 便利口）：

```
GET  /works/works                 列表（suite/kind/session/status/tag/q/sort/limit/offset）
GET  /works/works/stats           分类统计
GET  /works/works/<id>            单作品（元数据 + 状态摘要 + 引用清单）
GET  /works/works/<id>/document   当前领域文档（?key=deck）
GET  /works/works/<id>/versions   版本列表
GET  /works/works/<id>/version/<n> 某版本快照
GET  /works/works/<id>/assets     引用的 blob 清单
POST /works/works/<id>/rollback   {version}
```

后期的本地作品浏览界面（类 ddr0 前端）直接调这组接口：按 suite/kind/tag 分类、按 updated_at 看最近、
全文搜索、看版本历史、回滚。封面走 `cover_asset` → `/assets/<sha>`。

## 7. 迁移与兼容

- 存量文件（`deck.json`/`journal.jsonl`/`checkpoints/`）一次性导入 DB，旧文件保留作备份。
- 旧 `@media/<sha>` 引用继续可解析（别名）；迁移时把字节并入统一 blob 仓、引用改写为 `@asset`。
- 内联 base64 在迁移与每次写入时被抽取闸消灭。
- localStorage 键、对外全局名、事件契约不变（客户端无感）。
- **schema 迁移（V2-3）**：开库时迁移执行器自动补齐落后版本（单事务 + 冷备 + 失败拒绝开库）。
- **消费方数据迁移**（如 offline-ddr0 JSON→SQLite）：一次性、幂等（`work_meta` 标志）、先冷备源目录、
  逐件 `tx`、坏件跳过并报告；**导出格式（`exportAll`）是跨版本交换契约，引擎更换不得改变它**（V2-6）。

## 8. 适配者

### 8.1 第一个适配者：PPT
- `BridgeStore` 已支持 `{backend}` 注入 ⇒ `SessionStores.create(key)` 改用
  `workStore.backendFor({suite:'ppt',kind:'deck',sessionId:key})`，`DocumentSession`/路由/客户端零改。
- 稿件（manuscript）作为 `kind:'manuscript'` 的作品或 deck 作品的随件存储。
- PPT 的 `media/` 仓并入 `assets/` 仓（同 sha256 key），引用统一 `@asset`，`/media/<sha>` 留作兼容别名。

### 8.2 第二个适配者：offline-ddr0（画廊类，v2 新增）
- 本地作品库从自造 JSON 引擎收敛到 work-store 唯一真源：`lib/workstore-repository.mjs`
  （`WorkStoreRepository`）实现 `LocalWorkRepository` 契约，`meta.ddr0` 存完整 wire item、
  `doc.code/doc.session` 存正文、版本走 `saveVersion`、摄入台账走 `work_journal type:'ingest'`。
- 画廊桥 `lib/workstore.mjs` 注入共享服务（不自开句柄），按 `suite` 分流剔除 `ddr0-local` 防重复计数，
  idmap 落 `work_meta ddr0.wsIdmap`。
- 装配决策 `lib/repository.mjs resolveLocalRepository()`：`storage:'workstore'|'json'` 开关 +
  服务缺席优雅降级 + 一次性迁移（`lib/migrate-json.mjs`）。分层对照见附录 A。
- 主站同步 `lib/sync.mjs`（手动触发，离线优先）：版本台账 `work_meta ddr0.sync` 门控
  （台账版本===上游 `latest_version` 且非 force → 零代码请求），新作品/升版才拉代码，
  sha256 去重；落盘单事务 `ensureWork/updateWork(meta.ddr0 含 latest_version)+writeState+saveVersion`
  （旧版归档），同时刷新 mirror 快照。传输独立在 `lib/remote.mjs`（可注入 mock，唯一出网模块），
  同步组件不私开句柄、不发请求，只编排——仍是 V2-1 服务注入路径。
- 媒体物化 `lib/media.mjs`（v2 加固）：同步时把作品引用的远程媒体（`has_code:false` 音视频作品的
  `media/launch/attachments` + 代码/描述内嵌的外部图片视频 URL）下载进内容寻址资产仓
  （复用 `@capyclaw/asset-service` `createFileAssetStore`，sha256 去重+读时校验），引用改写为局部
  `/api/works/media/file/<sha>.<ext>`，`createMediaHandler` 带 Range 分片直出。**出网物化在适配层
  （sync）完成，存储层 `refs.mjs` 保持纯——只处理 `data:` URI（`extractDataUris`），绝不发请求**；
  这正是 §0「存储层纯、适配层编排」与 V2-5「重资产内容寻址引用、正文不留外部活体 URL」的落地。
  下载失败保留原 URL 降级、不阻塞作品落盘；版本门控跳过的媒体作品二次 run 按需补物化（不升版）。
- 迁移方案与映射细节：`B/official/capyclaw-offline-ddr0/docs/STORAGE-MIGRATION.md`。

## 9. v2 强制条款（V2-1…V2-6，可验收）

### V2-1 单一真源强制（服务注入是唯一消费路径）
- 消费方一律通过 `ctx.workStore` 使用存储，启动时 `assertServiceApi(ctx.workStore,{name:'workStore',major:1})`。
- **禁止**消费方 `import { createWorkStore } from '@capyclaw/work-store/src'` 私开句柄。`createWorkStore`
  只允许三类调用者：work-store 驱动自身、迁移/修复工具（一次性、显式标注）、测试。
- 依赖声明：消费插件 `requires` 加 `workStore.store@^1`；拿不到服务时**显式降级并告警**，不得静默自造替代存储。
  （foundation loader 只硬门禁 `os.*`，非 os 能力声明不保序 ⇒ 降级而非硬失败，避免整个消费插件不可用。）
- 服务可达性：http-router 插件经 `routes(app,{…,service})` 的 `service('workStore')` 访问器取服务
  （内部走 `getService` 跨隔离探测，不直接读 `ctx[name]`）。
- **验收**：conformance 扫描消费方源码，出现对 `work-store/src` 的直接 import 即 fail（白名单须显式标注理由）。

### V2-2 事务与原子性（多步写必须单事务）
- `tx(fn)`：单 SQLite 事务，异常整体 ROLLBACK、正常 COMMIT，禁嵌套。
- 「目录 + 状态 + 版本」组合写必须在一个 `tx`；`saveVersion`/`rollback` 自身单事务。
- 崩溃恢复：WAL 已 COMMIT 不丢、未 COMMIT 整体不可见；消费方不得依赖「写了一半」中间态。
- **验收**：「tx 中途抛错 → 目录/状态/版本全回到事务前」「saveVersion 后重启 → 版本与指针一致」。

### V2-3 持久化与模式迁移（显式 durability + 迁移执行器）
- 显式 `WAL + synchronous=NORMAL + busy_timeout=5000 + foreign_keys=ON`（WAL+NORMAL = 应用崩溃不丢、
  断电最多丢最近一个 checkpoint 窗口；v1 未声明 synchronous 落在缺省 FULL，v2 显式 NORMAL 并写明取舍）。
- `work_meta.schema_version` 配迁移执行器（单事务补齐、失败拒绝开库保留原文件）；迁移前自动冷备。
- 关库契约：`close()` 前 `wal_checkpoint(TRUNCATE)`。
- **验收**：「v1 库开库自动升到当前 schema」「迁移失败库文件不被破坏 + 冷备存在」「synchronous=NORMAL」。

### V2-4 生命周期与资源（谁开谁关，卸载零残留）
- `ctx.workStore` 句柄由驱动持有并在 dispose 时 close；消费方**不 close 共享服务**，不持有需自行 close 的私开句柄。
- 消费插件长驻资源（定时器/轮询/子进程/自建连接）必须登记可回收清理：`ctx.effect` / lifecycle-hook `onStop`；
  http-router 现已把 **routes() 返回函数登记为 disposer**（dispose 先 unmount 再调它）。
- **验收**：「close() 后句柄释放（再操作抛错）」「mount → dispose → 无残留 interval/句柄」。

### V2-5 通用化修订（去套件专属假设）
- `listCheckpoints` 返回通用形状 `{name,ts,createdAt,size,meta}`，**不解析 payload 内部结构**
  （含 seq/applied_seq 等会话字段也不默认解析）。业务/协议扩展字段由套件适配层经
  `{project}` 显式声明叠加（`project(payload,base)→扩展字段`，合并约定同
  document-workbench `store/projection` 的 `projectCheckpoint`）；旧 payload 原样保留，
  `readCheckpoint` 返回全量，套件投影兼容读旧形状，无需迁移数据。
- 删除分层：`deleteWork` 软删；`purgeWork` 硬删（FK 级联清 state/versions/checkpoints/assets）+ journal
  tombstone `{type:'purge',id,ts}`。画廊「删除」映射 purgeWork（磁盘回收），回收站映射 deleteWork。
- 查询截断显式：`listWorks` limit 钳 1–500，`total` 为全量计数；消费方不得把「取满 500」当全量（须分页）。
- 字节阈值：结构化文本单件 ≤ 256KB 内联，超限/二进制走 `@asset`（见 §3）。
- **验收**：「任意 JSON checkpoint 不报错」「purge 后关联表无残留 + tombstone」「截断时 total>items.length」。

### V2-6 摄入与幂等（drop-folder / inbox 标准协议）
- 任何「外部投递 → 入库」通道遵循同一协议：
  1. **完成标记**：投递方先写 `.part`/临时名，完成后原子 rename 进 inbox；摄入方只读无 `.part` 文件。
  2. **幂等键**：显式 `id`/`idempotency_key` 优先，缺省内容 sha256；摄入前查 `work_journal(type:'ingest',key)` 去重。
  3. **单事务入库**：去重记录 + ensureWork + writeState + saveVersion 同一 `tx`；成功才 rename done/，失败 bad/。
  4. **至少一次投递 + 恰好一次入库**：投递方可重试，摄入方靠幂等键不重复。
- 导出格式稳定契约：`exportAll` 形状是跨版本交换格式，引擎更换不得改变（迁移回滚与跨会话互通前提）。
- **验收**：「同一文件投递两次只入一次」「.part 不被摄入」「入库中途崩溃重启不重复不丢失」「exportAll 跨引擎一致」。

## 附录 A：消费方分层规范（画廊类插件）

存储层只产出结构化数据；以下三层不得混入存储实现（offline-ddr0 迁移的对照模板）：

| 层 | 职责 | 禁止 |
| --- | --- | --- |
| wire 适配层 | 领域记录 → 站点 wire 契约（如 ddr0 ~45 字段），**全插件唯一一份映射** | 存储层直接吐 wire 字段 |
| render 层 | HTML/查看器模板、work-v1 包装、iframe srcdoc | 存储层内嵌 HTML 模板 |
| inbox 层 | V2-6 协议的投递摄入 | 存储层自带轮询与文件搬运 |

装配层（plugin.mjs）只做路由分发与契约装配，存储实现经 `LocalWorkRepository` 接口注入，引擎可换而路由零改。

## 附录 B：v1 → v2 差异速览

| 项 | v1 现状 | v2 |
| --- | --- | --- |
| 单一真源 | 原则性表述，无强制 | 服务注入唯一路径 + import 扫描验收（V2-1） |
| 多步写 | 跨调用非原子 | tx(fn) 单事务（V2-2） |
| durability | synchronous 未声明（缺省 FULL） | 显式 WAL+NORMAL 并文档化（V2-3） |
| schema 演进 | 只记版本号 | 迁移执行器 + 自动冷备（V2-3） |
| 资源回收 | 无契约 | 谁开谁关 + dispose 零残留验收（V2-4） |
| checkpoint | 假设 deck 形状 | 通用形状（V2-5） |
| 删除 | 仅软删 | 软删 + purge（tombstone）（V2-5） |
| 查询截断 | 静默取满 500 | total 全量计数 + 分页（V2-5） |
| 摄入 | 无标准 | 完成标记 + 幂等键 + 单事务（V2-6） |
| 字节阈值 | 仅 @asset 原则 | 256KB 内联上限成文（V2-5） |