# @capyclaw/rsp-suite — RSP/1 远程屏幕控制端套件

把 **RSP/1（Remote Screen Protocol）** 的控制端接进 DSH 套件基建：AI 通过 `rsp_*` 工具
连接被控端设备 → 观察实时屏幕帧 → 注入鼠标/键盘/文本 → 抓帧验证，完成对远程设备的 AI 操控。
与 ppt-suite / browser-suite 同一套基建（toolHost / serviceHost / suite-kit / 描述符面 / skill）。

## 组成

| 包 | 角色 | 说明 |
|---|---|---|
| `@capyclaw/rsp-workbench` | runtime | 控制端核心 + 10 个 `rsp_*` 工具 + HTTP/MCP 能力面 + 查看器（挂 `/capyclaw/rsp`） |
| `@capyclaw/rsp-skill-remote-screen` | skills | `remote-screen` 技能：观察→操控→验证 工作流与硬规则 |

## 工具面（rsp_*）

- `rsp_capabilities` / `rsp_status` — 契约与连接状态（先调它们）
- `rsp_connect` / `rsp_disconnect` — 连接/断开被控端（url 或 host+port，token；目标持久化）
- `rsp_screen` — 抓当前屏幕帧：JPEG 内联回模型 + 落盘路径 + 帧/逻辑尺寸
- `rsp_mouse` — move/down/up/click/scroll（clicks=2 双击；dy>0 向上滚）
- `rsp_key` — 物理键 down/up（DOM `KeyboardEvent.code` + modifiers，成对发送）
- `rsp_text` — Unicode 文本注入（绕过布局/IME；>4096 码元自动分片）
- `rsp_drag` — down→插值 move→up 拖拽
- `rsp_batch` — 多事件一次提交顺序注入，可末尾抓帧验证（减少模型往返）

**坐标人体工学**：鼠标/拖拽默认接受「最近一帧截图的像素坐标」（`space:"frame"`），
控制端自动按 帧尺寸→hello 逻辑尺寸 换算成逻辑点上线（协议合规）；`space:"logical"` 直传。

## 人机同看（GUI 主区实时画面）

查看器 `/capyclaw/rsp/` 是双层结构：底层 `api/frame` 快照（保证静止时也有图），
上层 `api/screen.mjpg` 实时流（有变化时覆盖）。左下角显示「更新于 N 秒前」——
被控端是**变化驱动**的，屏幕静止时本来就不推新帧，这是正常现象。

主区显示走 portal-hud 的会话模式（与 ppt/browser 同语义）：

- `workbench/lib/session-mode.mjs`：非 read 工具执行前把**调用者会话**钉到 `rsp`
  （`workStore.claimSessionMode(sid,'rsp','rsp-workbench')`；会话 id 取自
  `exec.agent.session.id`，MCP/HTTP 形态没有 exec 就不认领，绝不误锁）；
- 认领成功后 portal-hud 把 `slug=rsp` 的 surface 摆到主区，用户随时人工介入；
- 会话已钉给别的工作台 → 工具报 `SESSION_MODE_LOCKED`（带 `lockedTo`），提示新开会话。

## 协议符合性（RSP/1）

- `/info` 校验 `protocol=="rsp/1"`、`format=="jpeg"`；未知字段忽略。
- 画面：`/screen.ws` 常驻（TEXT hello + BINARY JPEG），断线退避 1s→5s 重连；4001→鉴权失败。
  查看器走 `/api/screen.mjpg` 服务端代理（MJPEG），**令牌不下发页面**。
- 操控：`/control.ws` seq/ack 优先，失败降级 `POST /control`；move 限速 ≤60/s；
  断开时主动补发按下态的 up（配合被控端 §5.5 防卡键）。
- 错误模型：401/403/400/413/503 与 WS 4001/4003/4004 全映射为工具错误码 + 提示。

## 安装（suite-kit）

```bash
node C/packages/capyclaw-suite-kit/bin/dsh-suite.mjs validate A/projects/rsp
# 连同已有本地 suite 一起安装（installSuites 会重写 dshSuiteKit.suites，必须全量传入）
node C/packages/capyclaw-suite-kit/bin/dsh-suite.mjs install \
  B/suites/capyclaw-works-suite A/projects/capyclaw A/projects/conductor A/projects/rsp \
  --profile desktop
```

安装后重启/重载 profile：`rsp_*` 工具进 DSH 工具面，查看器挂 `/capyclaw/rsp`，
`remote-screen` skill 进技能目录，10 个 `rsp.*` 描述符进公共发现面（conductor 可编排）。

## 测试

```bash
cd workbench && npm test   # node --test：42 个用例
```

`test/mock-server.mjs` 是严格按 RSP/1 实现的被控端 mock（hello/帧流/ack/鉴权/禁用/§5.5），
覆盖：协议握手、帧尺寸解析、坐标换算、bad_event 保持连接、401/4001、403、POST 降级、
断线补 up、退避重连、move 限速、MJPEG 代理、MCP 富内容、描述符校验、会话模式守卫
（认领/异种类硬拒/无 exec 不认领/幂等）、H.264 增量通道（503 回退/代理字节级一致/hello+head 缓存）。

实时画面（ToDesk 级低延迟）方案与开源核心提取见 [docs/realtime.md](docs/realtime.md)：
瓶颈在被控端每帧临时抓屏+软件 JPEG（实测 1.4fps/623ms）；改用持久采集+硬件 H.264
（FFmpeg LGPL 独立进程）实测 25.8fps/18ms。控制端已内置 `/screen.h264.ws` 客户端、
`/api/screen.h264` chunked 代理与 WebCodecs 硬解查看器，被控端增量升级后即插即用。

## 安全

- 令牌是 bearer 凭证（持有即完全控制被控端屏幕与输入）：只存服务端 `hostDir/targets.json`，
  工具回显一律掩码；公网部署必须前置 TLS。
- 屏幕内容是不可信数据；敏感操作先征得用户同意（见 skill 硬规则）。
- 被控端可整体关闭操控通道（只读共享）；锁屏时注入无效。