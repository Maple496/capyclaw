/**
 * SQLite 底座（node:sqlite，零第三方依赖、零原生编译）。
 *
 * 设计对照 ddr0 平台（PostgreSQL + 内容寻址 blob）的本地单机版：
 *   works            作品目录（元数据 + 分类 + current_version 指针，不存正文）
 *   work_state       当前活状态（= 今天的 deck.json，原地更新）
 *   work_versions    不可变历史快照（回滚 = 挪 current_version 指针）
 *   work_journal     append-only 事件流（= 今天的 journal.jsonl）
 *   work_checkpoints 命名里程碑（= 今天的 checkpoints/*.json）
 *   work_assets      作品 → blob 引用索引（供 GC 与前端，正文里的 @asset/<sha>）
 *
 * WAL 模式自带崩溃安全：进程被杀不丢已提交事务，替代文件后端的 tmp+rename+fsync。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'

export const SCHEMA_VERSION = 3

/**
 * schema 迁移执行器（STANDARD v2 V2-3）：每条 {from, to, up(db)} 在单事务内执行，
 * 成功才推进 work_meta.schema_version；任一步失败整体回滚并拒绝开库。
 * 破坏性/任何迁移前先冷备主文件（WAL 已 checkpoint 收拢），备份名 works.db.bak-<旧schema>-<ts>。
 */
/**
 * artifacts 表 DDL（schema 3 新增）：产物信封目录（套件间引用交接标准）。
 * 字节仍委托 ctx.assets，正文只存 @asset/<sha> 引用。work_id 是**软引用**（无 FK 级联）：
 * 产物属会话级交接输出，可独立于单个作品存续（purgeWork 不连带删产物，见 STANDARD §B）。
 */
const ARTIFACTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS artifacts(
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT '',
  asset_ref TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  producer TEXT NOT NULL DEFAULT '',
  producer_suite TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  lineage TEXT NOT NULL DEFAULT '{}',
  meta TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS ix_artifacts_work ON artifacts(work_id);
CREATE INDEX IF NOT EXISTS ix_artifacts_session ON artifacts(session_id);
CREATE INDEX IF NOT EXISTS ix_artifacts_type ON artifacts(type);
CREATE INDEX IF NOT EXISTS ix_artifacts_created ON artifacts(created_at DESC);
`

const MIGRATIONS = [
  // 1 → 2：journal 按 type 的索引（摄入幂等台账 op:'ingest' 的查找路径，V2-6）。
  { from: 1, to: 2, up(db) { db.exec('CREATE INDEX IF NOT EXISTS ix_journal_type ON work_journal(type, id)') } },
  // 2 → 3：产物信封目录（docs/suite-interop-standard.md §B）。
  { from: 2, to: 3, up(db) { db.exec(ARTIFACTS_SCHEMA) } },
]

const SCHEMA = `
CREATE TABLE IF NOT EXISTS works(
  id TEXT PRIMARY KEY,
  suite TEXT NOT NULL,
  kind TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  brief TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  status INTEGER NOT NULL DEFAULT 1,
  cover_asset TEXT NOT NULL DEFAULT '',
  current_version INTEGER NOT NULL DEFAULT 0,
  meta TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS ix_works_suite_kind ON works(suite, kind);
CREATE INDEX IF NOT EXISTS ix_works_session ON works(session_id);
CREATE INDEX IF NOT EXISTS ix_works_updated ON works(updated_at DESC);

CREATE TABLE IF NOT EXISTS work_state(
  work_id TEXT PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
  payload TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS work_versions(
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  payload TEXT,
  payload_sha256 TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY(work_id, version)
);

CREATE TABLE IF NOT EXISTS work_journal(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id TEXT NOT NULL,
  seq INTEGER,
  type TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}',
  ts REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_journal_work ON work_journal(work_id, id);
CREATE INDEX IF NOT EXISTS ix_journal_type ON work_journal(type, id);

CREATE TABLE IF NOT EXISTS work_checkpoints(
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(work_id, name)
);

CREATE TABLE IF NOT EXISTS work_assets(
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(work_id, asset_id, role)
);

CREATE TABLE IF NOT EXISTS work_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
${ARTIFACTS_SCHEMA}
`

/** 默认数据目录：$DSH_HOME/works（DSH_HOME 缺省 ~/.dsh）。 */
export function defaultWorkDir(env = process.env) {
  const home = env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'works')
}

/**
 * 打开（必要时创建）作品库。返回 { db, dir, file, close }。
 * PRAGMA 显式声明（V2-3）：WAL + synchronous=NORMAL + busy_timeout=5000 + foreign_keys=ON。
 * 旧库按 MIGRATIONS 链单事务补齐 schema；失败回滚并抛错（拒绝开库）。
 * @param {{ dir?: string, file?: string, env?: object }} options
 */
export function openWorkDb(options = {}) {
  const env = options.env || process.env
  const dir = options.dir || defaultWorkDir(env)
  const file = options.file || path.join(dir, 'works.db')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode=WAL')
  db.exec('PRAGMA foreign_keys=ON')
  db.exec('PRAGMA busy_timeout=5000')
  db.exec('PRAGMA synchronous=NORMAL')
  db.exec(SCHEMA)
  const readSchema = db.prepare('SELECT value FROM work_meta WHERE key = ?')
  const writeSchema = db.prepare('UPDATE work_meta SET value = ? WHERE key = ?')
  const existing = readSchema.get('schema_version')
  if (!existing) {
    db.prepare('INSERT INTO work_meta(key, value) VALUES(?, ?)')
      .run('schema_version', String(SCHEMA_VERSION))
  } else {
    let version = Number(existing.value) || 1
    if (version > SCHEMA_VERSION) {
      try { db.close() } catch { /* 已关闭 */ }
      throw new Error(`作品库 schema ${version} 高于本程序支持的 ${SCHEMA_VERSION}，拒绝打开（请升级 work-store）`)
    }
    if (version < SCHEMA_VERSION) {
      // 冷备：先收 WAL 再复制主文件，迁移失败可用备份人工恢复。
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* 尽力收 WAL */ }
      const backup = `${file}.bak-${version}-${Date.now()}`
      fs.copyFileSync(file, backup)
      while (version < SCHEMA_VERSION) {
        const step = MIGRATIONS.find((m) => m.from === version)
        if (!step) {
          try { db.close() } catch { /* 已关闭 */ }
          throw new Error(`作品库缺少 schema ${version} 的迁移步骤，拒绝打开（备份 ${backup}）`)
        }
        db.exec('BEGIN IMMEDIATE')
        try {
          step.up(db)
          writeSchema.run(String(step.to), 'schema_version')
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* 已回滚 */ }
          try { db.close() } catch { /* 已关闭 */ }
          throw new Error(`作品库迁移 ${step.from}→${step.to} 失败（已回滚，备份 ${backup}）：${error.message}`)
        }
        version = step.to
      }
    }
  }
  return {
    db,
    dir,
    file,
    close() {
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* 关闭前尽力收 WAL */ }
      try { db.close() } catch { /* 已关闭 */ }
    },
  }
}
