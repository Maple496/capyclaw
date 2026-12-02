# CapyClaw 离线 ddr0

> 离线版 ddr0 客户端 —— CapyClaw 插件套件的一部分

把 `port-8223`（离线版 ddr0：零登录、游客态、单文件前端 + 快照回放 API）挂到 DSH 共享宿主的
`/offline-ddr0`，装进 profile 后直接在浏览器里打开就是一个**断网也能用**的 ddr0 站点：站点前端、
社区列表、作品详情、作品代码（29 个作品、23.6MB）全部打包在插件里，命中即由宿主半直出，一个字节都不出网。

> 2026-11 版起不再是「前端本地 + 数据反代」：ddr0.com 的 CDN 到期、上游一律 512，所以镜像
> （`mirror/`）成了主数据源，反代只在镜像目录缺失时兜底。重新抄一份见下文「离线镜像」。

---

## 📦 安装

### 通过 DSH 插件系统

```bash
dsh plugin add @capyclaw/offline-ddr0
```

或在 DSH 的插件面板里安装本目录（解压即装，无需构建）。

### 通过 NPM

```bash
npm install -g @capyclaw/offline-ddr0
```

> **依赖**：需要 `@capyclaw/foundation` ≥ **0.1.8**。旧版 foundation 只在启动时同步探测一次
> 宿主网页端口，探测不到就永久另起端口，桌面宿主里会表现为面板一直显示
> 「离线站没有响应」（站点其实活着，只是不在 `/plugins/foundation-shared/…` 上）。

---

## 🚀 使用

安装并启用后，DSH 左侧全局面板区（和「插件」「自动化任务」同一排）会多一个「离线 ddr0」图标：
点它，主区域用同源 iframe 打开离线站；侧栏入口的 id 与主区域的 key 都是 `offline-ddr0`。

也可以直接访问 **共享宿主前缀 + `/offline-ddr0`**。DSH 里共享宿主默认挂在
`/plugins/foundation-shared`，所以实际地址是：

```
/plugins/foundation-shared/offline-ddr0/
```

入口图标不自己拼这个前缀：宿主半把 `sitePath` 注入成 `__DSH_OFFLINE_DDR0__`，浏览器半还要先探测
`/config.json` 能通才开 iframe，探测失败时依次退回默认前缀与根前缀，再失败就画一句「离线站没有响应」
而不是把 404 页当站点显示。

偏移来自 foundation，不来自本插件：`http-router@1` 的 `mount` 只决定挂载点内那一段，外层前缀由
共享宿主统一提供。因此插件不写死浏览器前缀——每次请求按 `req.url`（原始全路径）和
`url.pathname`（宿主可能已剥前缀）现算，于是：

- 首页与所有前端路由都由本地 `static/index.html` 直接返回（单文件，不走后端），
  回程时把注入脚本里的 `var SUB = '…'` 换成当次前缀，并在 `<head>` 最前面插一段 shim：
  站点是按「挂在根上的 port-8223」写的，`/api/…`、`/config.json`、`/media/…` 都是根绝对路径，
  shim 给 `fetch` / `XMLHttpRequest` 补上本次前缀，挂在任何子路径下都不会 404；
- `/config.json`、`/api/*`、`/media/*` 先查 `mirror/`：命中即直出，未命中给温和空载荷
  （不 502、不 404，前端不会卡在错误页）；`/config.json` 直出时同样把 `apiBaseUrl` 改写成同前缀，
  `viewer_caps` 缺 `community.read` 时同样补上（根会话快照本来就带，属幂等）；
- 镜像目录不存在时才退回反代 `backendUrl`（老行为，便于对着活的后端联调）；
- 深翻页（`offset>0`）没有快照时返回空页，避免把第一页重复端出去导致无限滚动；
- `/v1/*`（执行器 / LLM）显式 404 JSON，不掉进 SPA 兜底。

---

## 🧳 离线镜像（mirror/）

`mirror/` 是从 ddr0 真源站抄下来的接口快照，随插件一起分发，断网时就是全部数据：

```
mirror/manifest.json   条目表：{ key:'GET /api/x?y=1', method, path, status, contentType, file, size }
mirror/files/NNNNN.*   原始响应体（json / js / html / 图片）
```

抓取范围（`scripts/capture-mirror.mjs`）：

- 站点首页、`/api/bootstrap`、`/api/gate`、`/api/gate-keys`、`/api/auth/me`；
- 8 个分区列表 + `/api/my/favorites`（56 个作品的完整卡片数据）；
- 每个作品的详情 JSON、`description-md`、`reactions/…/mine`；
- 作品的运行产物 `/api/works/works/{id}/version/{v}/js`、`decorator.js`（29 个作品约 23MB）。

**完全离线可用**：浏览分区/收藏、看作品详情与说明、打开并运行带代码的作品（PPTist 编辑器、HexGL 赛车、
Canvas 文档编辑器、Squiggle 涂鸦等）。
**仍需联网**：AI 对话类入口（`chatwindow` 作品本来就只是对话窗口，要活的后端）、登录、上传、
发表/评论等写操作——镜像对写请求回 `{status:'ok'}`，界面不报错，但不会真的落库。

重新抄一份（源站活着时，例如 CDN 续费后内容有更新）：

```bash
# 令牌在 ~/.dsh/profiles/<profile>/plugin-data/ddr0-account/state.json 的 account.session
node scripts/capture-mirror.mjs <sessionToken>            # 增量
node scripts/capture-mirror.mjs <sessionToken> --force    # 全量重抓
DDR0_ORIGIN_IP=1.2.3.4 node scripts/capture-mirror.mjs <token>   # 换源站
```

脚本用 SNI=`ddr0.com` + `Host: ddr0.com` 直连源站 IP，绕开已经到期、一律 512 的 CDN；
新增条目写进 `manifest.json`，非 200 的条目在收尾时统一丢弃，不会把错误页端给前端。

---


离线站（2026-11 版起）自带一套「外部主题」接口，本插件直接使用它，不另造协议：

- `window.Theme`：`current()` / `apply(mode)` / `persist(mode)` / `followExt()` / `setFollowExt(bool)`；
- `window.ThemeSync`：`start()` / `refresh()`——开启跟随后每 10s 调一次 `GET /api/theme/sync`，只认
  返回里的 `mode: 'light' | 'dark'`；
- 存储键：`<site.slug>_theme`（首帧模式，CSS 解析前同步读，避免「先白后黑」）、
  `<site.slug>_theme_follow_ext`（跟随开关，`'1'` / `'0'`）。

`/api/theme/sync` 只在镜像前端里有调用方，FastAPI 后端并没有这个端点（公网与反代都是 404），所以由本插件的
**宿主半**接管：`GET` 回 `{ mode }`，`POST { mode }` 记下当前明暗并回 `{ ok, mode }`，其它方法 405。浏览器半做四件事：

1. 读 `ctx.theme.getTheme().active.colorScheme`（`theme` 是可选服务，缺了才回落到
   `prefers-color-scheme`），并订阅 `theme/change`——DSH 切主题、换主题包、或偏好是 `system` 而系统配色
   翻转时都会重放；
2. iframe 装载**前**写 `<slug>_theme` 并把 `<slug>_theme_follow_ext` 置 `'1'`（父页面与站点同源），
   首帧即正确，且站点的 10s 轮询从此生效；
3. 装载后调 `Theme.setFollowExt(true)` + `Theme.apply(mode)`（立即对齐，不等 10s），再 `ThemeSync.refresh()`
   拉一次；DSH 主题变化时按同样三件重放；
4. 每次变化都 `POST <站点前缀>/api/theme/sync`，让站点自己的轮询和 DSH 拿到同一份真源；另外按站点桥协议发
   `{ type: 'fw:theme', mode }`，站点回问 `theme-query` 时只应答自己这个 iframe。

站点内仍然可以自己切主题，但既然外部跟随是开着的，下一次轮询（≤10s）就会回到 DSH 的明暗。

---

## 📥 本地作品库 · 统一持久化地基

完全离线、无需登录之外，插件自带一块**稳定持久化存储区**，作为基于 capyclaw 基建运转的作品的
**统一管理与唯一持久化地基**：别的会话生成的作品、甚至整段**会话**，都可以存进来，在站点里和线上
作品一样浏览、打开、运行，也能在面板里管理、更新、导出备份。

存储位置（profile 级，升级/重装插件不丢）：
`~/.dsh/profiles/<profile>/plugin-data/offline-ddr0/`

```
works.json        作品索引（最新在前）
works.json.bak    上一份完好索引（损坏自动回退）
meta.json         {schema, highWater, deleted[]}（id 单调不回用；deleted 是删除墓碑）
code/<id>.js      当前作品代码（HTML/会话 包成 work-v1 契约）
code/<id>.v<n>.js 历史版本（update 时留存）
sessions/<id>.json 会话型作品的消息体
inbox/ inbox/done/ 投递口 / 已处理（失败件 .bad；.part = 投递未完成，不读）
endpoint.json     跨会话发现：API 地址 + inbox 绝对路径
.lock/            跨进程互斥目录（holder.json 记 pid/token；死进程锁自动清理）
```

### 稳定性设计（为什么能当「唯一持久化地基」）

- **跨进程锁（fail-closed）**：所有写操作在 `.lock` 互斥内「重读 → 修改 → 原子写」。
  锁内 `holder.json` 记录持有者 pid/token：**存活进程的锁永不抢占**，竞争超时 3s 抛
  `E_LOCK_BUSY`（HTTP 回 503），绝不无锁执行；持有进程已死的锁立即抢占，无 holder 的
  残留锁 30s 后按 mtime 清理。自动化回归：4 进程 × 10 并发入库 40 条无丢失（`test/store.test.mjs`）。
- **原子写 + 备份**：统一走 `lib/atomic.mjs`（`tmp + fsync + rename + 目录 fsync`），
  索引/meta/会话/代码/endpoint 全部原子落盘；写失败**向上抛**（HTTP 回 5xx），绝不假装成功。
  索引保留 `.bak`，损坏先回退 `.bak`，再不行从 `code/` 重建。
- **删除墓碑序**：`remove` 先记 `meta.deleted` 墓碑（原子），再落索引，最后清文件。
  任意一步崩溃只留下「可重试的删除」：`code/` 对账与启动清扫都跳过墓碑 id，已删作品
  绝不复活；启动时自愈清扫孤儿文件，清干净后墓碑本身回收。
- **code/ 对账防丢**：`add` 先写 `code/<id>.js` 再写索引，故 `code/` 是 id 集合的真源；
  每次加载按 `code/` 补齐索引落后/损坏丢失的条目（墓碑除外），已提交作品永不丢。
- **id 单调**：`highWater` 先落盘再写作品，删除后不回用，`ref=LOCAL-<id>` 永远唯一。
- **inbox 幂等摄入**：内容 sha256（或显式 `idempotency_key`）stamped 到 `item.ingest_key`，
  重复投递只归档不入库；`.part` 后缀与隐藏文件永不读取，半截文件不会入库。
- **生命周期回收**：卸载/停用时 `lifecycleHook.onStop` 停 inbox 轮询、关 work-store 句柄，
  不留后台残留。
- **注入防护**：HTML/会话内容里的 `<` 统一转义为 `\u003c`，`</script>` 不会提前闭合脚本块。

> 演进方向：本 JSON 库是过渡地基，将按 `docs/STORAGE-MIGRATION.md` 分阶段迁入
> `@capyclaw/work-store`（SQLite 单一真源，STANDARD v2）；导出格式与投递方式保持不变。

### 入库方式（等价）

1. **文件投递（最省事，无需知道端口）**：往 `inbox/` 丢文件，2 秒内自动入库——
   - `.html` / `.htm`：完整 HTML 文档，自动包成 work-v1 契约（`Work.register` + srcdoc）；
   - `.js`：单文件作品脚本；
   - `.json`：`{name, code|html|session, description?, tags?, emoji?, author?, idempotency_key?}`。
   **投递协议**：先写 `<name>.part` 再 rename 成 `<name>`（半截文件不会被读到）；
   同内容（sha256）或同 `idempotency_key` 重复投递只归档不入库。
   处理完移入 `inbox/done/`，失败件加 `.bad`。
2. **HTTP**：`POST {base}/api/local/works`，body 同上。`base` 从 `endpoint.json`
   （或 `GET {base}/api/local/endpoint`）读，跨会话不用猜端口。

### 会话型作品（存储会话 → 点击打开 → 继续对话）

`session` 字段入库即生成一个💬会话作品：`{title, model?, sessionId?, continueUrl?, messages:[{role,content}]}`。
点击打开是一个自包含聊天查看器（渲染全部消息），底部「在 DSH 中继续对话 →」按钮跳回
`continueUrl`（缺省 `DSH_WEB_URL/?session=<sessionId>`）继续与 AI 对话。
`POST /:id/messages` 可追加消息并自动重生成查看器。

### 管理接口

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/local/works` | 列表（`?q=` 搜索） |
| POST | `/api/local/works` | 入库（code/html/session） |
| GET/PUT/DELETE | `/api/local/works/:id` | 详情 / 更新(留版本) / 删除 |
| GET | `/api/local/works/:id/code` | 代码（`?version=` 取历史版本） |
| GET | `/api/local/works/:id/versions` | 版本列表 |
| POST | `/api/local/works/:id/messages` | 会话追加消息 |
| GET | `/api/local/works/:id/session` | 会话消息体 |
| GET | `/api/local/export` | 全量导出（含代码+会话，备份） |
| POST | `/api/local/import` | 全量导入（恢复） |
| GET | `/api/local/endpoint` | 发现：base/absolute/inbox/store/api |

本地作品 id 从 `900001` 起、ref=`LOCAL-<id>`，与线上 `WORKS-xxxx` 不冲突；自动并入收藏/分类列表
（仅第一页前置，深翻页不重复）。面板顶栏「本地作品」抽屉可打开/删除，显示会话徽标与版本号；
「导入」选文件入库、「导出备份」一键下载全量 JSON。

---

## 🗄️ work-store 画廊 · 本地生成物直接进站点

除了上面的 JSON 本地库，插件还把 **`@capyclaw/work-store` 的 SQLite 本地库**接进同一套画廊：
别的会话用 PPT 工作台等生成的作品（deck），不用导出、不用入库投递，**自动**和线上作品、JSON
本地作品并列出现在收藏/分类列表里，点开即看。

- **数据源**：只读打开 `~/.dsh/works/works.db`（WAL 模式，第二只读句柄，与 PPT 写端并发安全；
  库不存在/打不开时静默降级，画廊照常显示其余作品）。经 `workStore.listWorks / getDocument`
  读取，不直耦表结构。
- **PPT 只读放映**：复用 ddr0 真实的 **PPTist 装饰器 `WORKS-3686@15`**（镜像内约 1MB 自包含包，
  Vue/echarts 全打包、零出网）。作品声明 `view.decorator` 钉这个装饰器、`view.source` 指向
  `%%%WORKS-WORKFLOW-SOURCE%%%` 分节；deck JSON 经 `description-md` 的 `view_source` 传入沙箱
  `ctx.viewDoc`，装饰器解析成幻灯片只读放映（点击/方向键翻页、右下角页码）。
- **按真实门类分组**：作品归到哪个频道由**装饰器**推导（`WORKS-3686`→PPT、`3684`→WORD、
  `3881`→EXCEL、`3691/3579`→绘画、`2592`→智能体），与 ddr0 真源站「按装饰器归类」一致；无装饰器
  的作品按标签关键词（游戏/桌面应用/智能体…）归频道。分区列表只前置**属于该频道**的本地作品，
  收藏/搜索/总表才前置全部——PPT 不会混进 WORD/游戏分区。推导与合并见 `categoryOfItem / mergeLocalItems`。
- **id 不冲突**：work-store 作品用数字 id **700000 段**（本地库 900001 段、线上 `WORKS-xxxx`
  互不重叠）；数字 id ↔ work-store 字符串 id（`ppt:deck:<会话>`）的映射注入共享服务时持久化在
  work-store `work_meta`（键 `ddr0.wsIdmap`），独立运行时回退
  `plugin-data/offline-ddr0/ws-idmap.json`，跨重启稳定。
- **`.works` 导出包**：`GET /api/works/<id>/bundle` 给出平台真源单文件——`%%%WORKS-META%%%` 段
  含 **`session_id` / `work_id` / `suite` / `kind` / `decorator`**（会话 id 一并写明，便于后续按会话
  拓展功能），`%%%WORKS-WORKFLOW-SOURCE%%%` 段装 deck 数据。
- **免登录 / 免权限 / 免好友**：纯本地游客态（`config.json` 的 `auth.guest:true`、`auth/me` 访客桩），
  登录/权限/好友/反应等线上社交面由镜像空载荷兜掉，本地一概不需要。
- **预装公开作品**：`scripts/preinstall-from-mirror.mjs` 把镜像里**已在各分组公开**的 ddr0 作品
  （37 个）一次性灌进 work-store SQLite，作为「预装作品」与本地生成物同库同画廊：
  `suite='ddr0'`、`kind=<频道>`、`sessionId='ddr0-<原id>'`，`meta.ddr0` 保留原站
  `{id,ref,decorator,category,emoji,author,description,tags}`。镜像里有 `/js` 代码包的（15 个，含全部
  小游戏/桌面应用）把代码存进 `doc.code` **自包含**，点开直接离线运行；装饰器代码仍由镜像共享直出
  （不重复搬 1MB×N）。预装项带 `preinstalled:true / ddr0_id`，合并列表时**按 ddr0_id 与镜像同 id 去重**
  （本地优先，total 不双计）。脚本幂等（已存在跳过），`--force` 覆盖、`--home` 指定库、`--mirror` 指定镜像。
  镜像缺 `view_source`/`.works` 数据的装饰器示例诚实留空（不造假数据）。

桥接实现见 `lib/workstore.mjs`（`createWorkStoreSource`），契约测试 `test/workstore.test.mjs`
（16 条：7 桥接契约 + 4 门类分组 + 3 预装/去重 + 2 性能：列表映射 / view_source / .works 含 session_id / id 稳定 /
装饰器解析 / 命中与降级 / 标题优先 / 门类推导 / 分区过滤 / 深翻页不合并 / 预装代码自包含 /
预装装饰器按 meta 解析 + code 回退镜像 / 预装与镜像同 id 去重 / 列表描述截断 / 标题解析持久化）。

持久化核心回归 `test/store.test.mjs`（20 条：CRUD 往返 / 版本 / 会话 / 墓碑删除与 id 不回用 /
崩溃窗口启动自愈 / 锁 fail-closed 与死锁抢占 / 4 进程并发入库 / 写失败向上抛 / inbox `.part`
完成标记与 sha256/显式键幂等 / 坏件 `.bad` / 导出导入幂等 / 索引损坏三级回退 / 原子写工具）。

抽层契约测试 `test/layers.test.mjs`（8 条：wire 两源字段契约与频道推导 / render 注入防护与
继续对话深链 / inbox 候选过滤与幂等键 / mirror-index bundles 取码与降级 / repository 全契约
委托 / work-store 桥 501 件分页取全量）。

Phase 2 引擎切换验收 `test/workstore-repository.test.mjs`（17 条：与 JsonRepository 逐字段
parity / 迁移往返 exportAll 逐字节一致+多版本归档保真+冷备 / 迁移幂等与空库 / 摄入 journal
台账重复投递只入一次 / 导出格式跨引擎互通 / 桥注入剔除 ddr0-local+idmap 落 work_meta /
装配工厂三路：workstore 自动迁移、服务缺席降级 JSON、storage=json 回滚、契约 major 校验）。

STANDARD v2 conformance（第二适配者）`test/conformance.test.mjs`（6 条：V2-1 源码扫描禁私开
句柄 / V2-2 add/update/addMessages 后目录·状态·版本不变量对齐 / V2-5 remove=purge 硬删无残留
+tombstone+id 不回用 / V2-6 inbox `.part` 完成标记+同内容/显式键幂等+重启不重复+坏件 `.bad`
+exportAll 形状稳定）。与底座 `@capyclaw/work-store` 的 conformance 套件对应同一套 V2-1…V2-6 条款。

主站同步验收 `test/sync.test.mjs`（10 条，mock 传输不打真网络：首拉全量预装+代码/版本/台账
落盘+mirror 刷新 / 版本门控二次 run 零代码请求 / 上游升版只拉该件+saveVersion 升版+旧版归档 /
sha256 去重 force 重拉内容未变不升版 / includeNew=false 只更新已预装 / 单件失败隔离 /
并发锁 E_SYNC_BUSY / 离线优先列表不可达 ok:false 不落脏数据 / remote 注入与 getJson 降级 /
同步后桥代码缓存按 manifest mtime 失效读到新码+wire 透传上游版本）。
同步按钮 UI `test/sync-ui.test.mjs`（8 条：vm 沙箱+fake DOM 真跑注入脚本——探测 200 挂按钮/
501 隐藏/点击 POST 报告 toast+刷新动作/409 提示/ok:false 失败提示/幂等守卫/前缀字面量/
plugin 接线源码扫描+SPA 源文件不含按钮）。
媒体物化 `test/media.test.mjs`（10 条：URL 扫描/结构化字段收集/本地 sha 识别/改写不改原 item/
下载落仓+本地形状幂等+失败降级/媒体直出 Range 206·suffix·416/sync 媒体作品 has_code:false 物化+
wire 透传可播/代码内嵌外部 URL 改写+mirror 刷新/版本门控跳过的媒体作品二次 run 补物化（healed）/
媒体下载失败保留原 URL 不阻塞落盘）。全量 `npm test` 共 **98 条**。

后端分层（STANDARD v2 附录 A）：`plugin.mjs` 只做装配与路由；`lib/repository.mjs` 是存储契约
薄缝 + `resolveLocalRepository` 装配工厂（按 `storage` 配置与 workStore 服务在场情况选
JSON/work-store 实现，含一次性迁移与优雅降级）；`lib/wire.mjs` 是前端 wire 字段形状的单一
真源（本地库与画廊桥共用）；`lib/render.mjs` 承载表现层模板；`lib/inbox.mjs` 是可复用的摄入
协议；`lib/mirror-index.mjs` 让镜像直出与画廊桥共读同一份 manifest 索引；
`lib/workstore-repository.mjs` 是 work-store（SQLite）契约实现（唯一真源），
`lib/migrate-json.mjs` 负责 JSON→work-store 一次性迁移（幂等+冷备）；`lib/media.mjs` 是媒体
物化适配层（出网下载+内容寻址落仓+引用改写+Range 直出；存储层 `refs.mjs` 保持纯、不出网）。

**存储引擎开关**：配置 `storage: 'workstore' | 'json'`（缺省 `workstore`，env
`DSH_OFFLINE_DDR0_STORAGE` 可覆盖）。workstore 模式本地作品落 work-store SQLite（WAL，
`ctx.workStore` 共享服务），首次启动自动迁移旧 JSON 库（冷备 `offline-ddr0.bak-<ts>`，
幂等）；服务暂不在场时降级 JSON 并明确告警（数据不丢，下次启动补迁移）。`json` 为回滚开关，
保留一个发布周期。迁移方案与映射细节见 `docs/STORAGE-MIGRATION.md`。

**主站同步（预装作品版本更新）**：离线包里的预装作品可以手动拉取主站最新版本——
「每件线上作品只拉一次，之后只有版本更新才拉，拉完落盘本地」。

- **触发（离线优先，不偷偷出网）**：画廊右下角「🔄 同步主站」浮标按钮（宿主注入层
  `lib/sync-ui.mjs`，不在 SPA 源文件里，重新同步前端不丢；JSON 回滚/降级时自动隐藏），
  或 `POST /api/local/sync`（body `{force?, includeNew?}`）跑一次，
  `GET /api/local/sync` 看台账摘要；或 CLI `node scripts/sync-remote.mjs [--force] [--no-new]
  [--home <DSH_HOME>] [--mirror <dir>]`。仅 workstore 模式且 workStore 服务在场时可用
  （JSON 回滚/降级返回 501）。并发锁防重入（运行中再触发 409）。按钮点击后显示进度，
  完成给报告摘要 toast，有更新/新增时带「刷新查看」动作。
- **版本门控**：一遍轻量列表 pass（8 频道，item 自带 `latest_version`）比对版本台账
  `work_meta 'ddr0.sync'`；台账版本 === 上游版本且非 force → **零代码请求**跳过。
  新作品/升版才拉该版本代码（有装饰器再拉 `decorator.js`），sha256 与台账比对，
  内容相同只刷台账不重复升版。
- **双落盘**：代码/版本进 work-store（单事务 `ensureWork/updateWork(meta.ddr0 含
  latest_version) + writeState + saveVersion`，旧版本归档可回读）；同时刷新 mirror
  对应代码/装饰器/详情/列表快照（原子写 manifest，索引按 mtime 自动失效，桥代码缓存随之失效）。
- **媒体物化（消除外部源失效）**：同步时把作品引用的远程媒体（`has_code:false` 的音视频作品的
  `media/launch/attachments`，以及代码/描述里内嵌的外部图片视频 URL）下载进本地内容寻址资产仓
  `<storeDir>/media-assets`（复用 `@capyclaw/asset-service` 的 `createFileAssetStore`，sha256 去重+
  读时校验），并把引用改写成局部路径 `/api/works/media/file/<sha>.<ext>`；`lib/media.mjs` 提供扫描/
  物化/改写/直出，`createMediaHandler` 带 **Range 分片**（视频拖进度条）先于 mirror 直出。媒体作品
  不要求代码（`has_code:false` 不算失败）；下载失败保留原 URL 降级、不阻塞作品落盘（`report.mediaFailed`）；
  版本门控跳过的媒体作品在二次 run 按需补物化（healed，不升版）。**存储层 `refs.mjs` 保持纯（只处理
  data:URI，不出网）——出网物化在适配层 sync 完成**。
- **范围**：更新已预装作品 + 发现并预装新公开作品（`includeNew`，缺省开；`--no-new` 关）。
- **传输**：`lib/remote.mjs` 直连源站 IP（CDN 到期 512，SNI/Host=ddr0.com），
  配置 `sync:{originIp,originHost,token,includeNew}`，env `DDR0_ORIGIN_IP` /
  `DDR0_ORIGIN_HOST` / `DSH_DDR0_SESSION`（公开读可空令牌）。逐件失败隔离，
  任何网络失败不影响本地 serving。真实联调需运行中宿主 + 可达源站（自动化用 mock 传输）。

---

## ⚡ 性能 · ETag 协商 + 列表瘦身

参考源站后端的缓存做法（装饰器 `ETag`+`If-None-Match`→304、内容寻址媒体长缓存），但本地后端
简单得多——只做协商缓存与载荷瘦身，不引入 Redis/连接池/增量压缩：

- **ETag + 304 协商**（`lib/http-cache.mjs`）：弱 ETag = `crc32(正文)+长度`，按 Buffer 身份用
  WeakMap 记忆（同一份代码不重复算哈希）。请求带 `If-None-Match` 命中即回 **304 无正文**，浏览器
  直接用缓存体。首页/列表/代码/装饰器/`.works` 全走这套。
- **缓存策略**：版本化代码/装饰器/`.works` 用 `private, no-cache`（每次复验、ETag 一变即新码——
  避开源站「immutable 长缓存把错误内容钉死一年」的坑）；镜像 `/js` 快照真不可变，保留
  `public, max-age=86400`；列表/首页 `no-cache`+ETag。上游 http 层自动 gzip，304 无正文不再重压。
- **列表瘦身**：列表项描述截断 140 字（`description_truncated`/`description_next_offset`），详情接口给
  全文。收藏列表 312KB→206KB（-34%）、游戏分区 30.5KB→12.7KB（-58%）。
- **标题解析持久化**：deck 标题解析结果写进 `ws-idmap.json` 的 `titles` 段（按 `updatedAt` 失效），
  冷启动列表不再为取标题读整份 deck。
- **实测**：装饰器（约 1MB）/首页（约 750KB）重开从「每次全量重传」变为 304 0 正文、亚毫秒~3ms。

协商层测试 `test/http-cache.test.mjs`（3 条：ETag 稳定/记忆、首发 200+复验 304 无正文、不匹配 200+HEAD 无正文）。

---

## ⚙️ 配置

| 键 | 环境变量 | 默认值 |
| --- | --- | --- |
| `backendUrl` | `DSH_OFFLINE_DDR0_BACKEND_URL` | `https://ddr0.com/apps/works/3904`（仅镜像未命中时兜底） |
| `sitePath` | — | `/plugins/foundation-shared/offline-ddr0` |
| 镜像目录 | — | 插件内 `mirror/`（存在即用；删掉就回退成纯反代） |

```yaml
# cordis.yml
plugins:
  offline-ddr0:
    backendUrl: https://ddr0.com/apps/works/3904
    # 宿主换过 foundation 的 http.basePath 时，把浏览器里看到的那段填进来
    sitePath: /plugins/foundation-shared/offline-ddr0
```

---

## 🧱 扩展点

只用 Cordis 官方扩展点，不自己 `createServer()` / `listen()`：

- `http-router@1`：`mount: '/offline-ddr0'`，在子 app 上 `app.use()` 托管前端与反代；
- `client-panel@1`：`bootGlobals` 注入 `__DSH_OFFLINE_DDR0__`（站点地址），浏览器半据此挂入口；
- `lifecycle-hook@1`：`onStop` 回收 routes 内部资源（inbox 轮询 + work-store 只读句柄）；
- 能力：`os.net@^1`（共享宿主）。
- 依赖：`@capyclaw/work-store`（画廊只读数据源；库缺失时降级，不影响镜像与 JSON 本地库）。

浏览器半（`client/client.js`）是 `window.__ModuleLoader__.load({ id: '@capyclaw/offline-ddr0', factory })`
形状的惰性模块：`apply(ctx)` 里只做 `ctx.slots.inject('sidebar.panellist', …)`（图标）与
`ctx.slots.inject('main', …)`（主区域 iframe），不 import 任何 Harness Client 包。

---

## 📁 结构

```
capyclaw-offline-ddr0/
├── plugin.mjs                 # foundation ABI 入口（clientPanel + httpRouter + lifecycleHook + 前缀 shim）
├── lib/proxy.mjs              # 反代兜底 + config.json / viewer_caps 改写
├── lib/mirror.mjs             # 离线镜像直出（精确 → 同 path → 同作品任意版本 → 空载荷）
├── lib/store.mjs              # 本地 JSON 持久化（fail-closed 锁+墓碑删除+对账防丢+幂等摄入+版本+会话+导出导入）
├── lib/atomic.mjs             # 统一原子写（tmp+fsync+rename+目录 fsync，失败向上抛）
├── lib/repository.mjs         # LocalWorkRepository 契约 + JsonRepository 薄缝 + resolveLocalRepository 装配工厂
├── lib/workstore-repository.mjs # work-store（SQLite）契约实现（唯一真源：meta.ddr0 wire+doc.code/session+版本+journal 摄入台账）
├── lib/migrate-json.mjs       # JSON→work-store 一次性迁移（幂等标志+整目录冷备+逐件 tx+坏件跳过）
├── lib/wire.mjs               # ddr0 wire 契约单一真源（两源共享骨架+各自差异，纯函数）
├── lib/render.mjs             # 表现层模板（work-v1 HTML 包装 / 会话查看器 / 继续对话深链）
├── lib/inbox.mjs              # inbox 摄入协议（候选过滤/解析/sha256 幂等键/归档，纯协议无锁）
├── lib/mirror-index.mjs       # manifest 单一索引（exact/byPath/bundles，mirror 与画廊桥共读）
├── lib/workstore.mjs          # work-store SQLite 画廊桥（注入共享服务+数字 id 映射+.works/装饰器+分页取全量）
├── lib/remote.mjs             # 主站远程客户端（源站直连传输，可注入 mock；唯一出网模块）
├── lib/sync.mjs               # 主站同步（版本台账门控+拉取+work-store/mirror 双落盘+sha256 幂等）
├── lib/sync-ui.mjs            # 同步按钮（宿主注入层浮标+toast，纯函数产 HTML，不碰 SPA 源文件）
├── lib/media.mjs              # 媒体物化（远程媒体下载进内容寻址资产仓+引用改写+Range 直出，复用 asset-service）
├── lib/http-cache.mjs         # ETag+304 协商缓存（crc32 弱校验+WeakMap 记忆）
├── client/client.js           # 浏览器半：侧栏入口图标 + 主区域 iframe
├── static/index.html          # 离线站单文件前端（port-8223 打包产物，SUB 已改写）
├── mirror/manifest.json       # 快照条目表
├── mirror/files/              # 快照响应体（56 个作品、29 份作品代码，约 23MB）
├── scripts/capture-mirror.mjs # 从源站抄快照（增量 / --force）
├── scripts/preinstall-from-mirror.mjs # 镜像公开作品灌进 work-store SQLite（幂等 / --force）
├── scripts/sync-remote.mjs    # 主站同步 CLI（手动更新预装作品版本 / --force / --no-new）
├── docs/STORAGE-MIGRATION.md  # 存储迁移方案（JSON → work-store 单一真源，分四阶段）
├── test/store.test.mjs        # 持久化核心回归（node --test，20 条）
├── test/workstore.test.mjs    # 画廊桥契约测试（node --test，16 条）
├── test/http-cache.test.mjs   # ETag/304 协商层测试（node --test，3 条）
├── test/layers.test.mjs       # 抽层契约测试（wire/render/inbox/mirror-index/repository/分页，8 条）
├── test/workstore-repository.test.mjs # Phase 2 验收（parity/迁移往返/幂等/跨引擎互通/桥分流/装配工厂，17 条）
├── test/conformance.test.mjs    # STANDARD v2 第二适配者验收（V2-1/2/5/6，6 条）
├── test/sync.test.mjs           # 主站同步验收（mock 传输：版本门控/升版/幂等/双落盘/失败隔离，10 条）
├── test/sync-ui.test.mjs        # 同步按钮验收（vm+fake DOM 真跑注入脚本：探测/点击/409/幂等/接线，8 条）
├── test/media.test.mjs          # 媒体物化验收（扫描/改写/落仓幂等/Range 直出/sync 媒体作品/healed/失败降级，10 条）
├── cordis.patch.yml           # 挂载补丁
└── README.md
```

`static/index.html` 由 `port-8223` 的打包器生成，唯一本地改动是打包期注入的子路径：源站是
`/apps/works/3904`，这里改成挂载点 `/offline-ddr0`。这行 `var SUB = '/offline-ddr0';` 同时是
替换标记——服务端每次回首页时按真实前缀重写它，所以**重新同步前端时必须保留这一行**，否则
插件会原样返回、前端前缀就停在这个默认值上。

---

## 📄 License

MIT
