# @capyclaw/unkernel-suite —— Linux 沙箱套件

在宿主进程内跑一台**真 Linux**：内核（Linux 7.x，真 MMU）编译成 WebAssembly，用户态是未修改的
**aarch64 Alpine**。启动约 100ms（worker 线程内），首次需要 Alpine 镜像（约 4MB，之后走缓存）。

- 引擎：[unkernel](https://github.com/pithings/unkernel)（npm `unkernel`）
- 领域：`unkernel`（**必须等于套件 slug**——会话模式锁的 kind 由认领方按 slug 给出，mode-gate
  判可见性是 `domain === lock`，写成 `linux` 会让锁了 unkernel 的会话看不到任何工具；事故见下），
  工具面 `linux_term_exec`（**只有一个**），skill `linux-sandbox`
- 页面：`/capyclaw/linux/` —— **整页就是一块终端**（黑底白字，没有其它面板）

设计取向：这块终端既是给用户看的，也是 AI 的操控面。AI 执行命令＝往同一块 pty 里打字，
用户能直接看着它敲、看着结果滚出来；不存在「AI 有另一条看不见的执行通道」。

## 工具面

| 工具 | kind | 说明 |
| --- | --- | --- |
| `linux_term_exec` | write | 往终端写一条命令并等它结束：`command` / `name` / `timeoutMs` / `reset` |

没有 `linux_status` / `linux_boot` / `linux_exec` / `linux_put` / `linux_get` / `linux_stop` /
`linux_net` / `linux_mount`：沙箱按需自动启动，文件进出、开关网络、停止沙箱都退化为**在终端里
打命令**（见 `skills/linux-sandbox/SKILL.md`）。

## 终端接口（HTTP）

| 方法与路径 | 作用 |
| --- | --- |
| `POST /api/term/open` | 打开/复用终端（`name`、`cols`、`rows`、`user`） |
| `GET /api/term/stream?name&since` | SSE 实时输出（`data` 事件带 `b64`；15s 心跳） |
| `GET /api/term/buffer?name&since` | **同步快照**：一次性返回缓冲区字节，不挂长连接（脚本/模型读屏用） |
| `POST /api/term/input` | 往 pty 写字节（`name`、`data`） |
| `POST /api/term/resize` | 改 pty 尺寸（`cols` 20–400、`rows` 5–200） |
| `POST /api/term/close` | 关闭终端 |

只读诊断面只有一个 `GET /api/status`（运行时/JSPI/镜像/dataDir 来源/limits 全在里面）加
`GET /api/surface`。**执行入口只有终端**：`/api/exec` 与 `/api/stop` 已删除（返回 404），
避免出现第二条看不见的执行通道；`/api/limits` 与 `status.limits` 完全重复、`/api/files`
和终端里的 `ls -l /work` 是同一件事，一并删掉（两份实现只会漂移）。

## 页面实现要点

- 无外部依赖的终端渲染器（`ui/app.js`）：不引 xterm.js，按「行缓冲 + 光标列」逐字符覆写，
  处理 `\r`、`\b`、`CSI K/J/G/H/A`，ANSI 其余转义丢弃；最多 2000 行。
- **`CSI J` 不能一律当清屏**：busybox ash 每次打提示符都会发 `\r~ # \x1b[J`，无参 `\x1b[J`
  的意思是「擦光标之后」，误当清屏会让整页永远是空的（这是本项目踩过的最大一个坑）。
- 尺寸自适应：用一个隐藏的 `.term-measure` 探针量字符宽高，按窗口大小算 `cols/rows` 并
  `POST /api/term/resize`，resize 250ms 防抖。
- 页面对 `ESC[6n`（光标位置查询）回 `ESC[1;1R`，否则 ash 会卡在那里等响应。
- 打开 `/capyclaw/linux`（不带结尾斜杠）时 `style.css` / `app.js` 会被解析到上一级而 404；
  `index.html` 里有一段内联脚本把它重定向到带斜杠的地址。
- 不支持完整 VT 仿真：`vi` / `top` 这类全屏程序显示不全（不假装支持）。浏览器里的终端 buffer
  是 pty 输出的按行重放，不是真屏幕。

## 默认安全值（config）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `allowNetwork` | `false` | 出网总闸；只由 config 决定，运行期没有开关（原 `linux_net` 已删），等价于永久关闭 |
| `memoryMiB` | `256` | 每台沙箱内存 |
| `maxVms` | `2` | 同时运行上限 |
| `execTimeoutMs` | `60000` | `linux_term_exec` 默认超时（最小 1000，上限 900000） |
| `maxOutputBytes` | `1048576` | 单次命令回传上限，超了报 `output_too_large` |
| `idleTimeoutMs` | `600000` | 空闲回收（`/work` 保留） |
| `execUser` | `root` | guest 默认用户；9p 挂载在 uid 1000 下读写不了，故默认 root（沙箱内 root，不是宿主 root） |
| `dataDir` | `<profile>/plugin-data/unkernel`（`/api/status.dirs.dataDirSource = ctx.profileContext`） | `/work` 与镜像元数据；宿主解析不到 profile 时退到 `%LOCALAPPDATA%\capyclaw\unkernel`，**不落 temp** |
| `distroCacheDir` | `''` | 覆盖 unkernel 镜像缓存目录（离线部署用） |
| `distroImage` | `''` | 直接指定本地镜像路径，跳过下载 |

## 为什么是 worker 模式

unkernel 在 `worker: true` 下把内核放进 worker 线程，宿主事件循环不被阻塞——
实测 guest 跑 7 秒 shell 忙循环期间宿主 10ms 定时器照常 tick 451 次。
inline 模式（`worker: false`）会把宿主事件循环整个卡住，**本套件不使用**。

## 限制（务必如实转达用户）

- 只有 **aarch64** 用户态：x86_64 ELF 跑不了；没有 GUI。
- 默认无网、宿主可见面只有 `/work`（9p 挂载）。
- 单核 + 默认 256MiB；CPU 密集比原生慢很多（`apk add python3` ≈ 3.4s）。
- wasm trap（内核 panic/越界）会结束整个沙箱会话；下次调用自动重启，`/work` 不丢。
- 空闲 10 分钟回收；最多 2 台。
- Alpine 镜像不在 npm 包里：首次启动从 GitHub release 下载并校验 sha256。离线部署把
  `alpine.erofs` 放进 `distroCacheDir`，或设 `distroImage` 指本地文件。

## 安装与自检

```bash
# 拼装（self-contained，含 unkernel 依赖）
npm run assemble:unkernel
npm run check:assemble:unkernel

# 注册（⚠️ install 会重写 dshSuiteKit.suites，一次传全部本地套件）
node layers/l2-libraries/capyclaw-suite-kit/bin/dsh-suite.mjs install \
  layers/l3-suites/capyclaw layers/l3-suites/rsp layers/l3-suites/mail layers/l3-suites/unkernel --profile desktop

# 单测（fake SDK，毫秒级）
npm --prefix layers/l3-suites/unkernel/workbench test
```

## 端到端验证（两层，都能离线跑）

```bash
# 1) 真内核单测：终端里跑命令（uname/id/退出码/stderr）、/work 9p 持久、pty open/write/echo/tty/resize/replay/exit、干净停机
UNKERNEL_E2E=1 node --test --test-isolation=none layers/l3-suites/unkernel/workbench/test/kernel.e2e.test.mjs

# 2) 产物级：import 拼装产物里的 vendored 副本，跑真内核（证明 self-contained 包自己就能跑）
node layers/l3-suites/unkernel/workbench/test/artifact-smoke.mjs
```

宿主侧（同源路径，拼在当前 DSH Web origin 之后；**页面地址结尾要斜杠**）：

```bash
curl /capyclaw/linux/__host__          # 挂载自检 + hostServices 探测
curl /capyclaw/linux/api/status        # 运行时/JSPI/镜像/dataDir 来源
curl /capyclaw/linux/api/surface
curl -X POST /capyclaw/linux/api/term/open -H 'content-type: application/json' -d '{"name":"default","cols":100,"rows":32}'
curl -X POST /capyclaw/linux/api/term/input -H 'content-type: application/json' -d '{"name":"default","data":"uname -m\n"}'
curl "/capyclaw/linux/api/term/buffer?name=default&since=0"   # 同步读回（b64 + text）
```

> 端口不写进文档：同一实例换机、换端口、或经反代时，写死的地址立刻过期，而且把内网拓扑
> 泄进说明书。要手测就自己拼 origin（`curl "http://<当前origin>/capyclaw/linux/api/status"`）。

改代码后**不需要重启宿主**（实测）：`npm run assemble:unkernel` → 用 plugin_manager
把 `@capyclaw/unkernel-suite` 关再开（`set_bundle false` → `true`）→ 再读 `/api/status`。
技能目录里的 `linux-sandbox` 会随 bundle 卸载/加载一起出现/消失，可作为「真的重载了」的旁证。

## 实测坑（写在这里省得再踩）

- **`CSI J` 的两种语义**：无参 `\x1b[J` 是「擦光标之后」，`\x1b[2J` 才是清屏。ash 每行提示符都发
  前者，当成清屏会让终端永远空白。
- **pty 行规程一次最多约 4096 字节**：往 `POST /api/term/input` 里一次塞 2.9KB 的 base64 会被截断成
  `>` 续行、引号不闭合、shell 卡死。写大内容要么分块（每块 ≤600 字符），要么 `base64 -d` 落地文件。
- **命令回显与哨兵噪音**：pty 会把整条命令行回显出来，所以工具用哨兵切分输出。哨兵藏在
  **OSC 序列**里：`printf '\033]9;#B<id>\007\n'` 与 `printf '\033]9;#D<id>%s__\007' $?`。
  渲染器把 OSC 整段吞掉 ⇒ 用户屏幕上**什么都不留**（早期用裸 `#B<id>` / `#D<id>0__`，每调用一次
  屏幕上就多一行垃圾）；而回显里只有字面量 `\033]9;…#B<id>`（反斜杠+数字，没有 ESC 字节），
  所以按 `\x1b]9;#B<id>` 匹配就只会命中真输出。行规程按 ONLCR 把 `\n` 翻成 `\r\n`，
  切输出后仍要归一 `\r\n`。
- **UI 渲染器必须能跨 chunk 处理转义**：SSE 的 chunk 边界会切开 `\x1b]…` / `\x1b[…`，切开时
  要 `term.pending` 留到下一块，别当普通文本打出来（否则屏幕上会出现 `]9;` 之类残渣）。
- **9p 挂载不支持 chmod**：`/work` 下文件权限恒为 `666`，`chmod +x` 不生效，直接执行会
  `Permission denied`。要跑脚本用 `sh /work/x.sh`。
- **`exec` 的 `timeout` 选项不生效**，只有 `AbortSignal` 管用；终端模式改用事件驱动的哨兵
  （`onData` 里一匹配到 done 就 resolve，不再 100ms 轮询）+ 自己的计时器。
- **首次 boot 可能慢一次**：镜像未缓存时要下载 4MB 并校验 sha256；缓存后 boot 100–600ms。
- **`exit` 会结束这块终端**：shell 一退出，pty 就没了（页面会自动开一个新的，工具下次调用也会重开）。
  要取非零退出码用 `sh -c '...; exit 3'`，不要直接在持久 shell 里敲 `exit`。
- **pty 输出是 CRLF**：行规程按 ONLCR 把 `\n` 翻成 `\r\n`，所以哨兵匹配要容忍 `\r`（早期版本在真内核上
  才会暴露，假 SDK 用纯 `\n` 测不出来）。
- **改含中文的源文件别用 PowerShell 管道**：`Get-Content | Set-Content -Encoding utf8` 会按 ANSI
  读坏 UTF-8，还会把 `//` 注释和下一行粘在一起。用编辑器/read+edit+write。

## 事故记录：领域名必须等于套件 slug

2026-11-30，session-bd22f09f：用户只说「画一个小狗」，会话却被锁成 `unkernel`，而工具一个都
不在面上。模型只好依次试 `skill unkernel`（不存在）、翻产物源码找工具名、最后自己写 PowerShell
走 `POST /capyclaw/linux/mcp` 才把命令送进终端——净耗 8 步。

两个原因，都是「名字有两份真源」：

1. **`createRegistry(..., { domain: 'linux' })`**：会话锁的 kind 是展示墙按 surfaces 行的
   **slug（套件名 `unkernel`）** 认领的，而 `mode-gate` 判可见性是 `domain === lock`：
   `'linux' !== 'unkernel'` ⇒ 该领域工具全部从工具面消失（分发层 guard 同样硬拒）。
   其他套件本来就 domain == slug（`mail` / `rsp`），只有这里写岔了。现在 `DOMAIN = 'unkernel'`。
2. **锁的提示文案按 `${kind}_*` 拼名字**：`unkernel_*` 这个命名空间与 `unkernel` 技能都不存在，
   等于用系统提示把模型往死路上引。现在 `awarenessText()` 从**路由卡**取 `entryTools` / `skill`，
   没有卡就明说「以工具列表为准」，只在否定句里出现 `<kind>_*`。

回归保护：`layers/l3-suites/unkernel/workbench/test/workbench.test.mjs` 断言 `status.domain === 'unkernel'`；
`layers/l1-drivers/capyclaw-tool-host/test/mode-gate-awareness.test.mjs` 断言锁文案里出现卡上的工具名、
且不出现「必须用 unkernel_*」。

## 目录

```
layers/l3-suites/unkernel/
  package.json  dsh-suite.json  cordis.patch.yml  README.md  THIRD_PARTY_NOTICES.md
  workbench/            # @capyclaw/unkernel-workbench（workbench@1，不 inject webServer）
    plugin.mjs  lib/{host,workbench,vm,tools,descriptors}.mjs
    contract/capabilities.json    ui/    test/
  skill/                # @capyclaw/unkernel-skill-linux
    plugin.mjs  skills/linux-sandbox/SKILL.md
```
