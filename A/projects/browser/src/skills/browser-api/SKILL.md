---
name: browser-api
description: 浏览器工具手册：browser_* 工具契约、ref 快照语义、登录态持久化、安全边界与报错处理。
whenToUse: 需要确认 browser_* 工具参数、理解 ref/STALE_SNAPSHOT 语义、处理引擎报错或配置（headless/evaluate）问题时。
---

# browser_* 工具手册

工具契约、inputSchema 与能力归属见 `references/tool-contract.md`（构建期生成，随包分发）。

## 固定流程

1. browser_capabilities：确认 contractVersion 与工具面；major 不一致停止并提示用户安装/升级浏览器套件。
2. 观察页面：browser_navigate 返回首屏快照；browser_snapshot 随时重看。快照含可交互元素（链接/按钮/输入框/下拉）与结构节点（标题/图片），每个带 ref=eN。
3. 动作只用 ref：browser_click / browser_fill / browser_select / browser_press；动作成功自动返回新快照。

## 输出形态（少跑一轮往返）

- **browser_screenshot 直接返回图片**（PNG 富内容块），同时给出落盘路径；看到图就是看到页面，不要再调 read_image 读同一路径。
- **browser_wait 返回等待后的新快照**；等条件优先用 selector（如 `.result`），ms 固定等待只作为最后手段。
- **browser_navigate 超时是软失败**：结果带 `[NAV_TIMEOUT]` 前缀 + 当前快照，页面通常已可操作，别当成空错误重开。
- click / fill / press / select / scroll / history / tabs(select) 成功后都自带新快照，直接用返回的 ref。
- **browser_act 批量连招**：`steps:[{op:"fill",ref,text},{op:"click",ref}...]`（≤10 步）一次往返做完，只回最终快照；中途不重拍快照，所以 ref 沿用打包前那份快照，跳转类动作放最后一步。
- **browser_click 三种定位**：`ref`（首选）/ `selector`（CSS）/ `text`（可见文案）。快照里没有的元素（无 role 的 div 按钮）用后两种兜底。
- **browser_drag**：`{ref|selector|text, toRef|toSelector|toText | dx|dy}`，滑块给 `dx`，拖放排序给 `toRef`；轨迹分步，松手后返回新快照。
- 一条消息也可以直接带多个 tool call：引擎按队列串行执行，结果一并返回。

## ref 语义

- ref 只在「当前标签页最近一次快照」内有效；页面变化后旧 ref 报 STALE_SNAPSHOT（错误信息自带提示）——重新 browser_snapshot 用新 ref，不要盲目重试。
- browser_tabs 管理 T1/T2… 稳定标签页 id；动作默认作用于活动标签页，也可用 tab 参数显式指定。

## 登录态与持久化

- 引擎使用持久化 profile：登录、cookie、localStorage 跨任务保留；browser_close 只关浏览器不丢登录。
- 资源回收与标签恢复：每会话引擎空闲超时（默认 30 分钟）或同时运行数超上限（默认 6）会被自动挂起，只释放浏览器进程、保留 profile 与标签记录；有人正在看实时画面（watching>0）的引擎不被回收。下次该会话再用浏览器时懒重启，并尽力恢复上次的标签页与活动页（死链跳过）。服务重启同理可恢复。
- 区分两种关闭：空闲回收 / 服务重启 = 挂起，下次自动恢复标签页；显式 browser_close = 重置，清空标签记录，下次是干净浏览器（登录态仍保留）。重开工作台面板时若引擎未运行但有标签记录，会自动恢复一次。
- 恢复有上限：只恢复最近 8 个标签页（活动页优先保留），`tabs.json` 落盘时按同一上限裁剪；这就是「窗口开太多也不怕」的边界——恢复是并发 goto，总耗时 ≈ 最慢的那一页（本地 5 页约 +168 ms，真站视网速）。新开标签页不受此限，需要更多可调 `DSH_BROWSER_MAX_RESTORE_TABS`（0 = 恢复全部）；`browser_status` 的 `lastRestore` 会如实给出恢复了几页、按上限跳过了几页。
- 孤儿进程兜底：宿主崩溃/被强杀残留的浏览器（占着 profile 锁）会被自动清理——按命令行 `--user-data-dir=<本会话 profile>` 精确识别，只杀父进程已死的真孤儿，不误伤用户自己的 Chrome；启动撞锁时强制清理占用者后重试一次（DSH_BROWSER_REAP_ORPHANS=false 可关）。
- 登录流程：导航到登录页 → 快照 → browser_fill 账号/密码（密码框在快照里掩码显示，填写不受影响）→ 提交 → browser_snapshot 确认结果。
- 登录态保险箱（跨会话共享）：每个会话的 profile 互相独立（新会话本来就没有旧 cookie），所以引擎另维护一份共享 cookie 保险箱 `<sessions>/login-vault/cookies.json`：启动时注入（`browser_status.loginVault.injected`），动作后节流落盘、挂起/停服时同步落盘；过期/分区 cookie 自动丢弃。任一会话登录一次，其他会话重启后也带着登录态。`DSH_BROWSER_LOGIN_VAULT=false` 可关。
- 登录失效如实提示：navigate 落地到跨主机的 `login./passport./sso.` 等登录页时，返回值带 `note`（登录态已失效、需重新登录）——此时提示用户扫码/输密码登录一次即可，保险箱会把新登录态带给所有会话；不伪造登录、不绕验证。
- DSH Web 鉴权墙：受控浏览器与宿主浏览器登录态独立，直接打开宿主 GUI 自身地址只会拿到 401 纯文本页（画面一行 `dsh web authentication required`）。navigate/snapshot/history/tabs 识别后返回带 `note` 与 `authWall`，工作台画面盖解释层——这不是站点故障：向用户说明并请其在宿主浏览器打开 dsh web 打印的带 token 地址；不要在受控浏览器里重试或试图「登录」宿主 GUI。

## 速度基线（引擎侧，2026-11 实测，见 bench/README.md）

- 机器节奏（`DSH_BROWSER_HUMANIZE=false`）典型动作 5–50 ms：点击 30–50 ms、按键 17 ms、fill 5 ms、多步 browser_act 3 步 50 ms；快照 1–7 ms（300 元素 4 ms、900 元素 7 ms）；导航 10–35 ms 视页面而定。
- 默认拟人档 fast：点击 30–52 ms、fill（11 字符）36 ms、browser_act 3 步 71 ms、滚动 50 ms。无头里「一个输入事件 = 一帧（16.5 ms）」，所以拟人成本 ≈ 轨迹点数 × 16.5 + 等待次数 × 16；fast 档已压到 3–4 个点、多数按键 0 ms 间隔。
- 冷启动约 464 ms（反检测优先用完整 Chromium；机器节奏约 200–260 ms），之后所有动作都走同一个已启用的上下文。旧标签页恢复是并发的，成本 ≈ 最慢那一页（5 页本地约 +168 ms）。
- 单步慢通常在站点侧（首屏渲染、长轮询），必要时调 DSH_BROWSER_NAV_TIMEOUT_MS（默认 30000）与 DSH_BROWSER_MAX_SNAPSHOT_CHARS（默认 40000，超大页面快照会截断并注明）。

## 拟人操作与反自动化指纹（默认开启）

- 动作层：鼠标走贝塞尔曲线 + 最小抖动（不是直线、不是瞬移），按下前有反应延迟、按住时长随机；键盘逐字符输入、键间间隔带分布、偶尔停顿，长文本走「粘贴」路径；滚动分多段带惯性。配置 `DSH_BROWSER_HUMANIZE_PROFILE=fast|normal|careful`（默认 fast：每动作多花 35–70 ms；normal 每步 200–700 ms），`DSH_BROWSER_HUMANIZE=false` 回到机器节奏。
- 指纹层：去掉 `--enable-automation`、`--disable-blink-features=AutomationControlled`、UA 与 `navigator.userAgent` 对齐（只删 `Headless` 一词，保持 `) Chrome/` 的空格；缓存到 `<hostDir>/ua.json` 与上层 `ua-cache.json`）、补 `window.chrome`/plugins/languages/platform/WebGL/Notification 权限/UA-CH、补丁函数伪装成 `[native code]`。`DSH_BROWSER_STEALTH=false` 可关。
- UA 版本以 CDP `Browser.getVersion` 为准（页面里的 `navigator.userAgent` 会被自己的补丁改写，用它探测等于照镜子）。注意 Chrome 的 UA 字符串按「版本削减」规则报 `major.0.0.0`（这是正常行为，不是假值），完整版本（如 `156.0.8078.4`）只进 UA-CH 高熵字段；`browser_status` 的 `ua`/`uaFull` 分别给出这两个值，排查风控先看它们。
- 启动器：反检测开启时优先 `channel: 'chromium'`（完整浏览器的新无头模式）。实测淘宝首页：默认 headless_shell 会触发 4 个可见 punish 框，换完整 Chromium 后降为 0（见 `bench/probe-stealth-modes.mjs`）。
- 驱动：`DSH_BROWSER_STEALTH_DRIVER=patchright` 会用 patchright（Playwright 的 stealth 分支，收敛 Runtime.enable 这类 CDP 泄漏面），没装则自动回落 playwright。
- UA-CH 网络头对齐：launch 的 userAgent 选项只改 UA 字符串，`Sec-CH-UA` 请求头仍由内核生成（bundled Chromium 只报 Chromium）。引擎用 CDP `Emulation.setUserAgentOverride` 的 userAgentMetadata 把请求头换成与页内补丁同一份品牌清单（`uaClientHints` 单一真源），JS 与请求头口径永远一致。实测 20 项指纹检查全过（`bench/probe-fingerprint.mjs`）。

## 礼貌调度（防高频/攻击形状，默认开启）

- 导航按主机间隔 900 ms + 0–400 ms 抖动、全局并发上限 2；动作限速 8 次/秒（连发才插等待，单动作不变）。重启恢复标签也受同一调度约束，避免「瞬间对同一主机并发 N 个 goto」的突发形状。
- 风险退避：导航收到 429/503、或落到登录墙/人机验证页时，该主机进入指数退避（4 s 起、翻倍、封顶 60 s），干净成功逐级回落。`browser_status.governor` 给出 inflight/各主机退避级/等待与退避计数。
- 实测（`bench/bench-governor.mjs`，本地限流站每秒 >3 请求即 429）：关调度器连发 12 次导航撞 9 次 429；开调度器 0 违规；连撞 3 次挑战页后下一次导航被推迟约 16 s。
- 配置：`DSH_BROWSER_POLITE=false` 全关；`_NAV_GAP_MS`/`_NAV_GAP_JITTER_MS`/`_MAX_CONCURRENT_NAV`/`_ACTION_RATE`/`_BACKOFF_BASE_MS`/`_BACKOFF_MAX_MS` 逐项调（间隔/并发/速率设 0 各自禁用）。

## 安全边界（如实，不伪造）

- 仅 http/https；URL 内嵌用户名/密码会被拒绝（URL_CREDENTIALS_DENIED）。
- browser_evaluate 默认关闭，调用返回 NOT_IMPLEMENTED 与开启方法；快照+ref 已覆盖绝大多数任务。
- 快照只覆盖主框架（iframe/shadow DOM 不入快照）；需要时用 browser_press Tab 或页面自身导航。
- 拟人/指纹只降低「一眼假」的特征，不解决验证码、滑块或登录墙；站点在服务端判定风险（如淘宝 MTOP 返回 `FAIL_SYS_TOKEN_EMPTY`、cookie 带 `x5sectag`）时如实报告并停止，不伪造登录态、不绕过验证。
- 人机验证只识别不破解：navigate 会探测常见挑战容器（滑块 nc/baxia、geetest、tcaptcha、captcha/punish iframe），命中时返回值带 `note` 提示「在工作台人工完成一次」。人工过一次后由登录态保险箱持久化，之后跨会话/重启保持。通用 drag/click 原语的力学成功率在本地练手台 `bench/captcha-lab.mjs` 实测（滑块/旋转/按序点击/拖放排序均 100%），并有轨迹回归测试钉住拟真度。

## 常见报错

| 错误 | 含义 | 下一步 |
|---|---|---|
| STALE_SNAPSHOT | ref 过期/定位歧义 | 重新 browser_snapshot |
| NAV_TIMEOUT | 导航超时但页面已有内容 | 用返回的快照继续；必要时 browser_wait(selector) |
| ENGINE_LAUNCH_FAILED | 本机没有可用浏览器 | npx playwright install chromium 或装 Chrome/Edge |
| TAB_UNKNOWN | 标签页 id 不存在 | browser_tabs(action=list) |
| URL_SCHEME_DENIED | 非 http/https | 换网页地址 |
| note/authWall（401 鉴权墙） | 打开了宿主 GUI 自身地址 | 向用户说明，改用宿主浏览器看 DSH 界面；不重试 |
