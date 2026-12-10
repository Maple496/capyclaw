# @capyclaw/capyclaw-file-center

**全机器一份的共享文件目录**：不可变字节 + 具名条目索引 + 一套引用语法 + HTTP 面 + `file_*` 工具面。

所有套件、所有会话、所有 agent 的文件进出都走这里。它是「中间层」，但只做**数据面**——
字节怎么进来、叫什么名字、谁能看见、什么时候清掉、怎么传给下一个消费者。
它**不懂格式**：不知道 `.pptx` 里面是什么，也不负责序列化/反序列化。那是各套件自己的适配器。

## 为什么需要它

在此之前：每个套件各自选一个目录导出、各自从某个目录导入，路径成为事实上的接口；
聊天附件只有 ppt 有一份私有解析；浏览器网页下载的文件进不了任何仓；跨会话传文件只能靠人肉拷。
结果是「谁都能碰文件系统」，但没有人知道某个文件还在不在、属于谁、能不能删。

现在：写文件的地方只有一处，跨会话交接靠引用（`@file/<id>`）而不是路径。

## 目录布局

```
$DSH_HOME/files/                   根（DSH_FILE_CENTER_DIR 或插件 config.dir 可覆盖）
  blobs/<sha256>                   不可变字节（唯一真源，只写一次）
  library/<fileId>__<name>         人类可浏览的硬链接视图（便利，可丢，可重建）
  tmp/<fileId>__<name>             物化副本（给只认路径的消费者，按 TTL 清理）
  index.sqlite                     具名条目索引（node:sqlite）
```

`blobs` 是内容寻址，所以同一份字节永远只有一份；`library` 是把 sha 映射回人类名字的视图，
所以「另一个会话去目录里找」是真的能找（`library/` 下直接看得见文件名）。

## 字节来源：`blob` 与 `attachment`（不复制字节）

条目多一个 `origin` 字段，表示字节在哪：

| origin | 字节位置 | 谁该用 |
|---|---|---|
| `blob` | 中心的 `blobs/<sha256>` | 套件自产、DSH 原生没有副本的产物（PPT 导出、截图、网页下载物） |
| `attachment` | **DSH 聊天附件仓**（`~/.dsh/attachments/v1/objects`），中心只存引用 | 用户上传的聊天附件 |

为什么附件不复制：DSH 附件仓的对象名**就是内容的 sha256**（本机实测 2740 个对象全部成立），
所以附件 id 可以直接当 `sha256` 用——去重、`@file/<id>`、HTTP 下载、物化全都照旧，
只有「读字节」那一步由 `resolveExternal` 现场定位回附件仓。把同一份字节再拷进 `blobs/`
只会让几百 MB 的体积翻倍，还引入两套生命周期（那边 never deleted，这边有 gc）。

代价与边界：

- 附件从宿主附件仓消失 ⇒ 读取报 `ATTACHMENT_NOT_FOUND`（HTTP 404），不会静默返回空。
- `library/` 视图只收 `origin=blob`：硬链接共享 inode，把宿主的附件字节链进可写目录后，
  一次就地编辑就会改到宿主自己的文件。
- `file_gc` 既不统计也不删除外部引用的字节——那是 DSH 的仓库，不归中心管。
- `stats` 里 `entryBytes` 含外部条目、`blobBytes` 只算中心实占，两者差额就是省下来的体积
  （另有 `linked: { entries, bytes }` 显式给出只登记引用的部分）。

## 条目形状

```jsonc
{
  "fileId": "f_m3k9x1a2b3c4d5e6",
  "name": "季度汇报.pptx",
  "mime": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "size": 1834201,
  "sha256": "9f2c…",
  "origin": "blob",
  "ref": "@file/f_m3k9x1a2b3c4d5e6",
  "url": "/capyclaw/files/f_m3k9x1a2b3c4d5e6",
  "scope": "work",
  "workId": "main",
  "sessionId": "s-123",
  "producer": "ppt_export_pptx",
  "tags": ["deck", "q3"],
  "meta": {},
  "createdAt": 1764000000000,
  "updatedAt": 1764000000000,
  "deletedAt": null
}
```

## 引用语法

| 写法 | 含义 |
|---|---|
| `@file/<fileId>` | 具名条目（推荐；跨会话交接用这个） |
| `file:<id>` / `f_xxxx` | 同义别名（便于手写） |
| `@asset/<sha256>` | 裸字节（无名；适合一次性素材） |
| `attachment:<hex>` | 聊天附件对象仓里的原始 id |
| `https://…` | 远程地址（只作入库来源，中心代下载） |
| `<本机绝对路径>` | 本机绝对路径（只作入库来源） |

## 工具面

| 工具 | 作用 |
|---|---|
| `file_put` | 入库五源：`path` / `url` / `attachment` / `base64` / `ref`。同字节同名字幂等去重。`attachment` 只登记引用、不复制字节。 |
| `file_list` | 按名字/标签/scope/workId/sessionId 列出条目 |
| `file_stat` | 看元数据（不返字节） |
| `file_path` | 物化成本机路径，给只认路径的消费者（browser_upload、office 导入、外部脚本） |
| `file_update` | 改名 / 改标签 / 合并 meta / 改 scope |
| `file_delete` | 软删（`purge:true` 硬删） |
| `file_gc` | 清过期 tmp、无引用 blob、超期软删、library 死链 |

`file_*` 的 `domain` 刻意留空：**不受模式锁限制**，任何模式、任何会话都能搬文件。
文件是跨套件基础设施，不属于任何业务域。

## HTTP 面（`/capyclaw/files`）

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/?q=&tag=&scope=&workId=&limit=` | 列表 |
| POST | `/` | JSON 入库（`data`/`base64`/`path`/`attachment`/`url`） |
| PUT | `/?name=` | 原始字节入库 |
| GET | `/<id>` | 下载（`?inline=1` 内联） |
| GET | `/<id>/meta` | 元数据 |
| PATCH | `/<id>` | 改名/标签/meta/scope |
| DELETE | `/<id>` | 软删（`?purge=1` 硬删） |
| POST | `/gc` | 清理 |
| GET | `/stats` | 占用统计 |

给非工具消费者用：套件 relay 是独立进程、GUI 面板、外部脚本都可能只想发一个 HTTP 请求。

## 给其它插件的服务

```js
const files = ctx.get('fileCenter')   // 缺席时要降级，不要自己再造一份目录标准
files.put(buffer, { name, mime, tags })
files.link({ sha256, name, mime, meta })   // 只登记引用（例：聊天附件），不复制字节
files.get('@file/f_xxx')
files.materialize('@file/f_xxx', { dir })
files.list({ tag: 'deck' })
```

服务名是 `fileCenter`（camelCase，与 `workStore`/`assets` 一致），刻意避开泛名 `files`，免得和宿主自带服务撞名。

## 跨会话 / 多 agent 协作

- 缺省 `scope=work`、`workId=main` ⇒ 同 work 下**所有会话共享**。A 会话 `file_put`，B 会话 `file_list` 就看得见，
  拿到 `@file/<id>` 直接 `file_path`/`file_stat`。这就是「存在指定目录、别人去目录里找」的标准形态。
- `scope=session` 收紧到本会话；`scope=global` 机器级共享（慎用，需显式指定）。
- 多 agent 传生成物：上游 `file_put` 把 `@file/<id>` 写进消息/产物信封，下游凭引用取——
  双方不需要认识对方，也不需要约定目录。

## 生命周期与回收

- 删除默认**软删**（`deletedAt`），条目仍在库里可审计。
- `file_gc` 回收三类东西：超期 `tmp/` 物化副本（默认 24h）、**没有任何存活条目引用**的 blob、
  超期软删条目（默认 7d）与 `library/` 死链。
- 仍被任一条目引用的 blob **永不删除**——引用计数靠 `SELECT 1 FROM files WHERE sha256=? AND deleted_at IS NULL` 判定，
  不需要额外账本，也就不会出现「账本和实际引用不一致」。
- `origin=attachment` 的条目**不产生 blob**，回收只删条目本身、不动字节；附件字节归 DSH 附件仓所有。

## 安全

- `blobs/` 只按 sha256 寻址、只读复制，不解析、不执行内容。
- 下载响应带 `x-file-sha256` 供消费者校验；`content-type` 用条目记录值，不按扩展名现场嗅探。
- 外部来源（`url` 入库）在 `meta.sourceUrl` 留痕。

## 测试

```bash
npm test    # node --test --test-isolation=none test/*.test.mjs
```

Windows 沙箱下必须带 `--test-isolation=none`：默认隔离模式要 spawn 子进程，会被沙箱拒成 `EPERM`
（跟被测代码无关）。