# @capyclaw/work-store

> DSH 通用**作品持久化底座**。把各套件（PPT、SVG、未来的任何生成物）的产出统一存进
> 一个 SQLite 作品库：结构清晰、分类清晰、版本不可变、字节只存引用。
> 向插件提供 `ctx.workStore`，并预留一组只读 HTTP 查询面，供后期的本地作品浏览界面（类 ddr0 前端）直接消费。

这是 ddr0 平台生产架构（PostgreSQL 存结构化 + 内容寻址对象存储存字节）的**本地单机版**：
零第三方依赖、零原生编译（DSH 自带 Node ≥ 22 内置 `node:sqlite`，WAL 自带崩溃安全）。

**完整标准见 [STANDARD.md](./STANDARD.md)（v2 已定稿）**：作品模型 / 存储分层 / 引用语法 / 服务 API（1.2.0）/
后端契约 / 前端查询面 / 迁移 / **§9 强制条款 V2-1…V2-6（conformance 可验收）** / 附录 A 消费方分层规范。
当前 schema 3（迁移执行器自动升级+冷备；v3 新增 artifacts 产物信封表，见 `docs/suite-interop-standard.md`）；适配者：PPT（backendFor）与 offline-ddr0（WorkStoreRepository 第二适配者）。

## 两条不可让步的原则

1. **结构化进数据库，非结构化只存引用。** 正文（deck JSON / 稿件 / 配置）落 SQLite；
   图片/音视频字节**从不进库**，落内容寻址 blob 仓，正文只写 `@asset/<sha256>`。
2. **单一真源、低耦合。** 一个作品只有一个权威存储；字节仓委托 `@capyclaw/asset-service`（`ctx.assets`），
   work-store 不自己造 blob 仓。套件之间不互相 import，都只依赖底座。

## 快速接入（套件侧）

持久化后端做成与 `@capyclaw/document-workbench` 的 `FileStateBackend` **同接口**，
`DocumentSession` 全可选链访问 ⇒ **换后端上层零改**：

```js
// 宿主：提供 ctx.workStore（defineDriver 自动 provide）
// 套件：把原来的文件后端换成底座后端，其余一行不改
const backend = ctx.workStore.backendFor({ suite: 'ppt', kind: 'deck', sessionId })
const session = new DocumentSession({ backend, documentKey: 'deck', initialDoc, summary })
```

文件专属旋钮（`fsyncEvery` / `journalMaxBytes` / tmp+rename）自然退役，由 SQLite WAL 接管崩溃安全。

直接用服务 API 也行：

```js
const work = ctx.workStore.ensureWork({ suite: 'svg', kind: 'drawing', sessionId, title: '图标' })
ctx.workStore.writeState(work.id, { seq: 1, svg: '<svg…>' })
ctx.workStore.saveVersion(work.id, payload, { note: '初版' })
ctx.workStore.rollback(work.id, 1)          // 挪指针 + 恢复状态，历史不可变
```

## 前端查询面（预留）

`ctx.workStore.routes({ basePath: '/works' })` 暴露只读浏览接口：列表（按 suite/kind/tag/会话筛选、
全文搜索、按 updated_at 看最近、分页）、分类统计、单作品、当前文档、版本历史、引用清单、回滚便利口。
封面走 `cover_asset → /assets/<sha>`。后期本地作品浏览界面直接调这组接口，无需再动存储层。

## 分类骨架（前端浏览的维度）

| 维度 | 字段 | 含义 |
|---|---|---|
| 套件 | `suite` | `ppt` / `svg` / …（谁产出的） |
| 类型 | `kind` | `deck` / `manuscript` / `drawing` / … |
| 会话 | `session_id` | DSH 会话 id（可空） |
| 标签 | `tags` | 首标签 = 频道（沿用 ddr0） |
| 状态 | `status` | 0 隐藏 / 1 正常 / 3 精选 |

自然键 `id = <suite>:<kind>:<session_id|_>`，`ensureWork` 幂等映射同一作品。

## 测试

```bash
npm test    # node --test --test-isolation=none test/*.test.mjs
```

**34 项**：
- `work-store.test.mjs`（9）：ensureWork 幂等 / writeState 往返 / 后端接口+journal+checkpoint /
  版本回滚 / listWorks 筛选分页 / updateWork 软删 / refs 三函数 / work_assets 索引 / HTTP 查询面。
- `document-session.test.mjs`（4，真 `DocumentSession` 集成）：push/runBatch/state/checkpoint 全链路落库 /
  重开完整恢复（重启不丢）/ state 损坏从 checkpoint 恢复 / 版本回滚与状态协同。
  集成测试用 devDependency 引入 document-workbench，**运行时不耦合**（底座 src 不 import 它）。
- `storage-v2.test.mjs`（9）：v2 增量能力——tx 单事务回滚/禁嵌套 / purgeWork 级联+tombstone /
  work_meta KV / findJournal 字面台账 / 通用 checkpoint 清单 / schema 1→2 迁移+冷备 / 高版本拒开 / PRAGMA。
- `conformance.test.mjs`（11）：**STANDARD v2 强制条款验收**（V2-1…V2-6）——消费方源码扫描禁私开句柄 /
  组合写中途抛错全回滚+重启指针一致 / v1→v2 自动升级+缺迁移步拒开且原文件不破坏 / close 后句柄释放 /
  任意 JSON checkpoint+purge 六表无残留+listWorks 截断 total / tx 内台账+findJournal 恰好一次。
  第二适配者 offline-ddr0 跑对应套件（`B/official/capyclaw-offline-ddr0/test/conformance.test.mjs`）。

## 默认库位置

`$DSH_HOME/works/works.db`（缺省 `~/.dsh/works/works.db`）；可经 `createWorkStore({ dir })` 或驱动配置覆盖。
