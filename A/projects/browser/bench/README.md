# browser 引擎性能基线与测量方法

这套基准脚本用来回答一个问题：**每一步浏览器操作到底慢在哪**。改引擎前后各跑一遍，就能看出改动是否真的有效，而不是靠感觉。

```bash
node bench/bench-engine.mjs --n=5      # 主基准：本地合成页 + 逐动作 p50/p95
node bench/probe-click.mjs             # 单次点击的 Playwright 环节拆解
node bench/probe-xfer.mjs              # 回传体积/形状对 CDP 的影响
node bench/probe-real.mjs              # 真实站点抽样（需要外网；离线环境会全超时）
node bench/tmp-server.mjs 8901         # 起一个本地计时站（/simple /list /heavy）
node bench/live-check.mjs              # 对**已部署**的工作台做端到端计时（默认 http://127.0.0.1:12939/capyclaw/browser）
```

- `bench/baseline.json` 是优化前的存档，`bench/last-run.json` 是最近一次结果（每次 `bench-engine.mjs` 覆盖）。
- 合成页覆盖五种真实形态：纯正文（0 交互元素）、表单、300 元素列表、900 元素重页、SPA 延迟注入、空壳页延迟注入。

## 实测数字（Windows / 无头 Chromium / p50，单位 ms）

| 动作 | 优化前 | 现在 | 说明 |
| --- | --- | --- | --- |
| click（ref / selector） | 108 / 122 | 30 / 52 | 输入事件改由 `input.mjs` 走 CDP 并批下发，不再逐条等回执 |
| fill（11 字符） | 80 | 36 | focus + 全选覆盖，省掉 `locator.fill('')` 的 actionability 检查 |
| press Tab | 96 | 17 | 原先固定 sleep 80ms 已去掉 |
| browser_act 3 步 | 121 | 71 | 只落定一次、只拍一次快照 |
| scroll | 64 | 50 | 滚轮分步并发下发 |
| snapshot 300 元素页 | 30 | 4 | |
| snapshot 900 元素页 | 95 | 7 | |
| navigate 900 元素页 | 118 | 35 | 导航 + 首次观察 |
| navigate 空壳页（延迟注入） | 517 | 335 | 等 DOM 变更而不是死等 networkidle 的 500ms 静默窗口 |
| 冷启动（launch） | 197 | 174–464 | 完整 Chromium + 并发恢复标签页 |
| 孤儿进程枚举（Windows CIM） | 每次启动 ~600–810 | 仅撞锁时 | 常规启动不再枚举 |

页内快照成本（900 元素页，`page.evaluate` 内实测）：`wall` 从 100ms 级降到 8ms，其中 cssPath 从 56ms 降到 3.7ms。

## 拟人档位（默认 fast）的开销

无头里「一个输入事件 = 一帧（16.5ms）」，所以拟人成本 ≈ 轨迹点数 × 16.5 + 等待次数 × 16。fast 档按这个公式压到理论下限：

| 动作 | 机器节奏 | fast（默认） | normal |
| --- | --- | --- | --- |
| click | 50 | 84–99 | 260–320 |
| fill（11 字符） | 12 | 82 | 500+ |
| act 3 步（fill,fill,click） | 50 | 120 | 700+ |
| scroll | 4 | 55 | 150 |
| 冷启动（完整 Chromium） | 200 | 526 | 526 |

- fast 档的做法：3–4 个贝塞尔点、按住 1–4ms、多数按键 0ms 间隔（连打攒成一次 `keyboard.type`）、只保留 12% 的偶发停顿。
- 需要更像人时用 `DSH_BROWSER_HUMANIZE_PROFILE=normal`（或 `careful`，带手误与退格），代价是每步 200–700ms。
- 完全不拟人：`DSH_BROWSER_HUMANIZE=false`，回到上表的「机器节奏」列。

## 三个关键结论（改动依据）

1. **回传形状比数据量更贵**：同样 900 条 entries，对象数组传输 28ms，压成一个字符串 1.3ms（`probe-xfer.mjs`）。所以页内把 entries 压成 `\u0001`/`\u0002` 分隔的字符串，`lines` 直接并成一整段文本。
2. **`requestAnimationFrame` 在无头浏览器里就是整整一帧（16.5ms）**：动作后无差别等两帧等于每次白扔 33ms。现在只在「动作确实改了 DOM」时补一帧。
3. **Windows 上枚举进程约 600–800ms**（`Get-CimInstance Win32_Process`，近 300 个进程）：绝不能放在每次启动的主路径上。常规清扫挪到服务启动后台跑，引擎只在撞 profile 锁时强制清扫重试。

补充两条（第二轮，输入通道）：**每个输入事件都要等一条协议回执 ≈ 一帧**，同帧内并发下发不改变页面看到的事件顺序（`probe-input-batch.mjs`：4 点轨迹 48.7→4.3ms、按下松开 25.6→2.6ms）；**`waitForTimeout(1)` 也是两帧（30ms）**，所以 `sleepMs` 对 <4ms 的等待直接跳过。

## 已经贴着地板的项目

- `locator.click()` 33ms 里绝大部分是 Playwright 的可见/稳定/命中检查；CDP 并发 press+release 只要 2.6ms，但会跳过「元素是否被遮挡」检查——所以只在已经做过 `elementFromPoint` 命中校验的 ref 路径上用。
- `page.evaluate` 往返 0.4–0.7ms、`mouse.click` 1.2ms，已经不是瓶颈。
- 冷启动是浏览器进程本身，只有在一次会话里复用上下文才能省掉；空闲回收策略要的是「省内存」，两者不冲突。
- 标签恢复改并发后，5 个页的恢复成本从「串行相加（真站 6.3s）」变成「最慢那页」；本地合成页实测 5 页 +168ms（`bench-restore.mjs`）。

## 拟人 / 反检测探针（2026-11 实测）

```bash
node bench/taobao-check.mjs --profile=fast --flow=search   # 淘宝体检：指纹 + 挑战判定 + 截图
node bench/taobao-search-direct.mjs                        # 首页暖场后直接整页加载结果页
node bench/probe-stealth-modes.mjs                          # headless_shell vs 完整 Chromium 新无头
node bench/probe-headed.mjs                                 # headed（窗口移到屏幕外）vs headless
node bench/probe-mtop.mjs [--channel=chromium] [--headed=true]  # 抓 MTOP 响应，看是拦了还是没发出去
node bench/probe-pointer.mjs                                # 单个输入事件 = 一帧的证据
node bench/probe-fill2.mjs                                  # fill 拟人 vs 机器节奏对照
```

- **启动器差别最大**：Playwright 默认 headless 跑 `chromium_headless_shell`，淘宝首页会留 4 个可见的 `_____tmd_____/punish` 框（baxia/x5sec）；换 `channel: 'chromium'`（完整浏览器新无头）后同样操作 punish 框为 0。
- **当前结论（修完 UA/插件/权限之后）**：淘宝首页判定干净 —— `punishFrame:false`、`baxia:false`、`webdriver:false`、UA 为 `… (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36`（头部与 JS 一致）、`Notification.permission=default`、210 个元素正常渲染。搜索页仍然只有骨架（27 元素、title 为空）。
- **服务端在接口层判定**：淘宝搜索页 `h5api.m.taobao.com` 返回 `FAIL_SYS_TOKEN_EMPTY::令牌为空` / `FAIL_SYS_SESSION_EXPIRED`，cookie 里带 `h5api.m.taobao.comx5sectag=608125`。纯 HTTP 直取 `s.taobao.com/search` 是 200 且无 punish；「首页暖场 + 直接整页导航到结果页」与「搜索框回车」两条路径结果相同（骨架卡、无商品），说明拦截落在 MTOP 会话维度而不是 DOM 指纹。
- **headed 并不自动通过**：把窗口移到屏幕外跑 headed（UA 变成正牌 Chrome），搜索结果同样是「加载中」——匿名会话 + 自动化来源的组合本身就足以被标记。
- 结论：客户端能修的都修了（webdriver、plugins、chrome.runtime、languages、WebGL、UA 与请求头一致、outerWidth、Notification 权限、完整 Chromium 启动器），剩下的要靠真实登录态或人工过挑战，属于「如实报告」的范围，不做绕过。这正是教科书式的答案：**指纹层全绿 ≠ 业务层放行**。

## 登录态保险箱 + UA 版本削减（2026-11 实测）

- 「换会话/重启就掉登录」有三层原因：①每会话独立 profile（设计使然，新会话没有旧 cookie）；②淘宝服务端把匿名自动化会话作废（MTOP `SESSION_EXPIRED`/`TOKEN_EMPTY`、`x5sectag`）；③我们曾把「自己补丁后的 UA」当真实值缓存。
- 修复③：UA 探测改走 CDP `Browser.getVersion`（页面 JS 值会被自己的 stealth 补丁改写）。同时发现 `Chrome/156.0.0.0` **不是假值**——Chrome 的 UA Reduction 规则就是 UA 串报 `major.0.0.0`，完整版本 `156.0.8078.4` 只出现在 UA-CH；所以缓存 v2 记 `{ua, build}`，UA 串保持削减版、完整版本单独喂给 UA-CH 高熵字段（`browser_status.ua` / `uaFull`）。
- 修复①：`src/mcp/login-vault.mjs` 共享 cookie 保险箱（`<sessions>/login-vault/cookies.json`，不共享 profile——profile 有进程锁）。启动注入、动作后 5s 节流落盘、挂起/停服同步落盘；过期/CHIPS 分区 cookie 丢弃。`bench/seed-vault.mjs` 可把某个已登录会话的 cookie 灌进保险箱。
- 实测：保险箱 222 条 cookie、新引擎启动注入 161 条后，`i.taobao.com/my_taobao.htm` 直接进已登录账户页（88VIP、购物车 178），无登录重定向——登录态跨引擎重启/跨会话保持。navigate 被跨主机重定向到 `login.*` 时返回值带 `note` 提示重新登录。
- ②仍属服务端判定：登录态被风控作废时如实提示扫码重登一次，保险箱随后把新登录态带给所有会话；不绕过验证。

## 验证力学练手台（本地 fixture，非第三方）

```bash
node bench/captcha-lab.mjs --n=20   # 滑块容差+轨迹 / 旋转 / 按序点击 / 拖放排序
```

- 只 QA 通用输入原语（drag/click）的交互力学，不做任何第三方验证码破解或图像对抗。
- 实测 n=20：slider/rotate 通过率 100%、轨迹拟真 100%（p50 29 个移动点、~987ms）；clickorder/sort 100%。
- 轨迹特征已用回归测试钉住（`test/human.test.mjs`「bezierPath 拖拽档」）：点数 18–34、终点精确、min-jerk 非匀速、单步不瞬移、有侧向弯折——防止以后性能优化把拖拽退化成瞬移。
- 真实站点的人机验证走「识别→人工过一次→保险箱持久化」：`challengeProbe`/`challengeNote`（engine.mjs）只识别容器并提示，不破解。

## 礼貌调度 + 指纹一致性（2026-11 实测）

```bash
node bench/bench-governor.mjs      # 本地限流站：开/关调度器对比 429 违规 + 退避演示
node bench/probe-fingerprint.mjs   # 真浏览器 20 项指纹口径检查（含请求头 vs JS）
```

- 调度器（`src/mcp/governor.mjs`，单一真源、跨引擎共享主机状态）：每主机导航间隔 900ms+抖动、并发上限 2、动作限速 8/s、风险指数退避 4s→60s。导航/历史/新标签/恢复标签全部过它。
- 限流站实测（每秒 >3 请求即 429）：`polite=false` 连发 12 次导航撞 **9 次 429**（攻击形状）；`polite=true` **0 违规**（11 次导航等待共 ~11.7s）；连撞 3 次挑战页后下一次导航被推迟 **~16s**（第 3 级退避）。
- 指纹一致性 20/20 全过：webdriver=false、UA 无 Headless、plugins=5 且带 mime、mimeTypes=2、pdfViewerEnabled、UA-CH brands 无 Headless 且高熵齐全、screen=1920×1080/availH=1040、outerHeight>innerHeight、chrome.csi/loadTimes、languages/Accept-Language=zh-CN、**Sec-CH-UA 请求头与 JS brands 完全一致**（CDP `Emulation.setUserAgentOverride` 的 userAgentMetadata 与页内补丁共用 `uaClientHints` 单一真源）。
- 单测：`test/governor.test.mjs` 16 例（假时钟钉间隔/并发/退避/限速/跨引擎共享）；`test/human.test.mjs` 指纹缺口回归；`test/engine.test.mjs` 调度配置 env/0 特判。全量 18 文件 152 例全过。
