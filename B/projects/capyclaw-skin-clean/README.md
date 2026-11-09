# B/projects/capyclaw-skin-clean — CapyClaw 品牌皮肤源码工程

这是 `@capyclaw/skin-clean` 的**源码工程**，结构参照 `B/projects/capyclaw-skin-aurora/`：
手写代码只放 `src/`，构建脚本只放 `build/`，测试放 `test/`；
生成的可安装包落 `B/official/capyclaw-skin-clean/`，zip 由发布器落 `B/dist/`。

```text
B/projects/capyclaw-skin-clean/
├── src/
│   ├── brand.mjs             缺省文案 / 长度上限 / 字体、徽标、logo 底板配色 / config 收敛（唯一数据源）
│   ├── client.template.js    浏览器半模板（构建时注入 DEFAULTS + STYLE + logo data URI）
│   ├── index.js              宿主半（foundation client-panel）
│   ├── package.json          插件清单
│   ├── cordis.patch.yml      bundle patch（含 brand / headline 配置）
│   ├── locale/{zh,en}.json   插件管理/详情页文案
│   ├── icon.svg              插件管理器图标（水豚贴纸）
│   ├── logo.svg              界面内 logo（水豚抱橘子，源自 vecart/blob-tangerine.svg）
│   ├── README.md             随包分发的使用说明
│   └── LICENSE
├── build/build.mjs           组装 + 自检 + 写成品 / --check 防漂移
├── test/skin.test.mjs        配置收敛、清单一致性、成品与源码同步
└── README.md
```

## 命令

```bash
cd B/projects/capyclaw-skin-clean

npm run build     # 生成 B/official/capyclaw-skin-clean（纯生成，勿手改）
npm run check     # 成品是否与源码同步 + 单测
npm run test      # 只跑单测
```

打包成可分发 zip（统一走发布器，不要手写 zip）：

```bash
node C/tools/capyclaw-plugin-release/bin/cli.mjs release capyclaw-skin-clean
# 产物：B/dist/capyclaw-skin-clean-0.2.0.zip（B 独立类）
```

## 为什么源码和成品分开放

- `src/` 只有人能读的输入：文案表、样式模板、清单、patch、文案；
- `B/official/` 是**给 dsh 装的东西**：`client/client.js` 已注入缺省文案，清单、patch、
  locale、icon 齐全，目录本身就能被 `dsh plugin add`；
- 两者用 `npm run check` 锁同步：改了 `src/` 忘记构建，或手改了成品，都会失败。

`src/brand.mjs` 是唯一数据源：构建把它注入浏览器半，宿主半 import 它收敛 config，
测试拿它校验清单与 patch。改缺省字标只需要改这一处，然后 `npm run build`。

## 设计要点

1. **只做品牌替换**。整支插件是一张样式表 + 一次 `document.title` 改写：藏掉官方标识
   与鲸鱼图标，用 `content` 画渐变字标，把 `src/logo.svg` 内联成 data URI 铺在侧栏
   与欢迎页的 logo 位；配色与布局一律不碰。
2. **字标与产品名可配置**。`brand` / `headline` 由 patch 配置，宿主半收敛后经
   `client-panel` 注入 `__DSH_SKIN_CLEAN__`；浏览器半有同值兜底，
   所以配置缺失或非法时仍是 `CapyClaw.com` / `CapyClaw`。`headline` 同时是窗口名
   （桌面端 `document.title` 即窗口标题），改产品名只改这一处。
3. **logo 只有一份**。`vecart/blob-tangerine.svg` 是插画源；`src/logo.svg` 是按同一配色
   重画的几何版——96 网格上 8 个图元：耳朵圆、头（大圆角矩形，左上角半径最大）、
   口鼻（同色矩形接在右下）、眼点、鼻子、橘子圆、叶子，外加一层 mask 在头顶挖出
   让橘子嵌进去的缺口（缺口是透明的，所以任何底色上都成立）。构建期编码成 data URI
   注入样式表，装完即生效、不需要静态资源路由。
4. **禁用即还原**。样式表在 `apply` 里插入、disposer 里移除；标题用
   `MutationObserver` 钉成品牌名，卸载时还原启用前的值。
5. **构建期自检**。`node --check` 解析生成的 JS、`yaml` 解析 patch、
   清单/文案/图标/logo/关键选择器一致性检查，避免把坏包交给发布器。
6. **打包不在本工程做**。zip 的命名、自包含依赖、发布闸只有
   `C/tools/capyclaw-plugin-release` 一份实现。

## 任务栏图标为什么没做

用户要求的三处位置里，第三处是 Windows 任务栏上的窗口图标。桌面端是 Electron：
窗口与任务栏图标来自 `DeepSeek Harness.exe` 内嵌资源（`resources/icon.png` 在打包
时写进 exe），`BrowserWindow` 构造时既没传 `icon`，也没有任何 ipcMain 通道暴露
`setIcon`；插件在 web 前端里跑，触达不到这一步。同一次改造里已经能让任务栏显示的
**名字**变成 CapyClaw（`document.title` → 窗口标题）。换**图标**只能改安装目录里的
exe/资源（会破坏签名、应用更新会被覆盖），属于另一条路线，未纳入本皮肤。
