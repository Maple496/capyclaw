# CapyClaw 品牌皮肤 · @capyclaw/skin-clean

把 DeepSeek Harness Web 界面的品牌换成 **CapyClaw**：侧边栏左上角是水豚 logo +
`CapyClaw.com` 字标，新会话欢迎页是同一枚 logo + `CapyClaw`，窗口标题也改成
`CapyClaw`（桌面端即任务栏与 Alt+Tab 上的名字）。

只换品牌标识，**不改配色、不动布局**：字标取主题 token，logo 自带配色且背景透明，
所以浅色/深色主题、其它主题插件都照常工作。

- 分类：`ui`（纯前端皮肤，无服务、无端口、无工具）
- 平台：`web`
- 依赖：`@capyclaw/foundation`（宿主半只用它的 `client-panel` 注入字标配置）

## 它会改什么

| 位置 | 变化 |
|---|---|
| 侧边栏左上角 | 隐藏官方 `deepseek HARNESS` 标识与图标，换成水豚 logo + 渐变字标 |
| 侧边栏折叠态 | 隐藏小鲸鱼图标（折叠态不显示字标） |
| 新会话欢迎页 | 鲸鱼图标换成同一枚水豚 logo，隐藏「预览版」徽章，把「探索未至之境」换成品牌名 |
| 窗口标题 | 浏览器标签页 / 桌面端窗口标题 → `CapyClaw` |

实现是**一张样式表 + 一次标题改写**：样式标签带
`data-plugin="@capyclaw/skin-clean"`，插件卸载或被禁用时整个标签被移除、
`document.title` 还原成启用前的值，界面立即恢复原样，不需要刷新页面。

logo 是 `src/logo.svg` 在构建期编码成的 data URI 内联进样式表（约 4 KiB，
96×96 viewBox 上 4 条路径：头、耳朵、眯眼、鼻孔；背景是透明通道，不铺底色），
所以装完即生效，不需要额外的静态资源路由。

窗口标题是唯一碰 DOM 的地方：CSS 改不了标题，只能写 `document.title`。
写入后用 `MutationObserver` 钉住（别的插件或路由改回去会立刻改回来），
并在卸载时还原。

选择器按 DSH Web 构建产物里的 CSS Modules 本地名片段匹配（类名形如
`WOwLGG_headline`），因此哈希前缀换掉也仍然命中；但若上游改了本地名本身
（例如 `_brand` 改名），需要同步更新选择器。

## 安装

在 DSH 内安装本地目录（插件会被链接进 profile）：

```bash
dsh plugin --profile desktop add /绝对路径/layers/l4-shell/capyclaw-skin-clean
```

或在 Web 界面：侧栏「插件」→ 安装 → 填本包目录的本地路径。装完刷新页面；
若通过 `plugin_manager` 安装，返回 `application: applied` 后即已生效。

离线分发用 `artifacts/publish/capyclaw-skin-clean-<version>.zip`：解压后目录本身即可安装。

## 配置（cordis.patch.yml）

```yaml
- id: capyclaw-skin-clean
  config:
    brand: CapyClaw.com   # 侧边栏字标，≤32 字符
    headline: CapyClaw    # 欢迎页标题 + 窗口名，≤24 字符
```

宿主半把这两个值收敛（去控制字符 / 双引号 / 反斜杠、压空白、截断）后，
经 `client-panel` 注入成页面开机全局 `__DSH_SKIN_CLEAN__`；浏览器半缺省
也有一份同样的值，注入缺失时不会白屏或空字标。`headline` 同时是窗口名，
改产品名只需改这一处。

## 结构

```text
capyclaw-skin-clean/
├── package.json        # dsh.bundle.patch + dsh.client + exports("./client") + ./icon + ./logo
├── cordis.patch.yml    # 插入 skin-clean 一行（含 brand/headline 配置）
├── brand.mjs           # 唯一数据源：缺省文案、长度上限、字体/徽标配色 + config 收敛
├── index.js            # 宿主半：config → __DSH_SKIN_CLEAN__ 开机全局（重复挂载幂等）
├── client/client.js    # 浏览器半：品牌替换样式表 + 窗口标题（构建生成，勿手改）
├── locale/zh.json      # 插件管理/详情页文案
├── locale/en.json
├── icon.svg            # 插件管理器里的图标（512 奶油底 + 水豚头，由 build/make-icon.mjs 从 logo.svg 生成）
├── logo.svg            # 界面内使用的水豚 logo（构建期内联成 data URI）
├── README.md
└── LICENSE
```

## 从源码构建

源码工程在 `archive/legacy-projects/capyclaw-skin-clean/`：

```bash
cd archive/legacy-projects/capyclaw-skin-clean
npm run build          # 生成 layers/l4-shell/capyclaw-skin-clean
npm run check          # 构建漂移检查 + 单测
```

## 兼容与边界

- 仅 Web 平台；桌面端（webview）用的是同一套 Web 前端，未单独验证；
- 桌面端窗口标题跟随 `document.title`，所以任务栏与 Alt+Tab 上的**名字**会变成
  `CapyClaw`；窗口/任务栏上的**图标**在插件层够不着（来自 Electron 主进程，
  而主进程锁在 `resources/app.asar` 里），要换得用
  `tooling/tools/capyclaw-desktop-icon` 那套安装目录补丁；
- 依赖 `background-clip:text` 做渐变字，Chromium 111+ 可用；不支持时字标
  退化为纯色文字（`-webkit-text-fill-color` 生效前的后备是可读的实色）；
- 与其它皮肤插件同时启用时，两边都只是在改品牌/配色，可能叠加，窗口标题
  以后挂载的插件为准；建议同一时间只启用一套皮肤；
- 没有设置行：启用/禁用就是插件本身，禁用即恢复原样。

## 验证

浏览器半逻辑回归（无需浏览器/认证）：`node --test test/client.test.cjs`（9 项全过）。
vm 沙箱 + mock document/MutationObserver，覆盖：钉标题/外部改写钉回/dispose 还原、
重复挂载共享 observer 且最后一份卸载才还原（任意卸载顺序）、BOOT 注入、卸载后再装、
cleanup 幂等。

## License

MIT
