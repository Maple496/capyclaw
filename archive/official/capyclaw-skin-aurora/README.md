# 极光皮肤 · @capyclaw/skin-aurora

给 DeepSeek Harness Web 界面换一套**深空青紫极光**皮肤：半透明星云底色、青绿品牌色、
靛蓝完成态，明暗两套配色都覆盖；设置 → 通用里一键开关，还能调光晕强度。

- 分类：`ui`（纯前端皮肤，无服务、无端口、无工具）
- 平台：`web`
- 依赖：`@capyclaw/foundation`（宿主半只用它的 `client-panel` 注入部署缺省值）

## 它会改什么

| 层 | 变化 |
|---|---|
| 画布 | 深海军蓝（暗）/ 冷雾白（亮）底色，`body` 上叠三团青、蓝、紫的固定光晕 |
| 表面 | 抬升面、菜单、弹窗、代码块、Markdown 卡片全部换成极光色阶 |
| 品牌 | 主色换成极光青（`#5eead4` / `#0f766e`），状态色加入靛蓝与琥珀 |
| 外壳 | 侧栏、滚动条、tooltip、toast、开关圆点跟随同一套 token |
| 交互 | 选中文本是半透明品牌色；焦点环、hover 底色与按钮态统一 |

它**不改**任何组件内部样式，也不替换页面根节点：所有颜色都走 DSH 主题运行时的
alias token 覆盖层（`theme.overrideTokens`），因此：

- 明暗切换时自动跟随（每层 token 都有 light/dark 两个值）；
- 关掉开关立刻恢复默认主题，不需要刷新；
- 与其它主题插件共存时按注册顺序叠加，后注册的层对同名 token 生效。

## 安装

在 DSH 内安装本地目录（推荐，插件会被链接进 profile）：

```bash
dsh plugin --profile desktop add /绝对路径/B/official/capyclaw-skin-aurora
```

或在 Web 界面：侧栏「插件」→ 安装 → 填本包目录的本地路径。装完刷新页面；
若通过 `plugin_manager` 安装，返回 `application: applied` 后即已生效。

## 使用

设置 → 通用 → 「极光皮肤」：

- **开关**：启用/关闭整套配色与星云底色；
- **柔 / 标准 / 浓**：三档光晕强度（对应 `intensity` 0.65 / 1 / 1.45）。

选择存在浏览器 `localStorage`（`dsh-skin-aurora:enabled` / `dsh-skin-aurora:intensity`），
跨刷新保留；换浏览器或清缓存后回到部署缺省值。

## 配置（cordis.patch.yml）

```yaml
- id: skin-aurora
  config:
    enabled: true    # 首次安装时的默认开关；用户改过设置后以本地选择为准
    intensity: 1     # 0.4–1.6，超界会被夹到边界；1 为标准
```

## 结构

```text
capyclaw-skin-aurora/
├── package.json        # dsh.bundle.patch + dsh.client + exports("./client") + ./icon
├── cordis.patch.yml    # 插入 foundation 与 skin-aurora 两行
├── index.js            # 宿主半：config → __DSH_SKIN_AURORA__ 开机全局（重复挂载幂等）
├── client.js           # 浏览器半：token 覆盖 + 星云样式 + 设置行
├── locale/zh.json      # 插件管理/详情页文案
├── locale/en.json
├── icon.svg            # 原创极光标
└── README.md
```

## 从源码构建

源码工程在 `B/projects/capyclaw-skin-aurora/`：

```bash
cd B/projects/capyclaw-skin-aurora
npm run build          # 生成 B/official/capyclaw-skin-aurora
npm run check          # 构建漂移检查 + 单测
```

## 兼容与边界

- 仅 Web 平台；桌面端（webview）同样加载，但未单独验证；
- 依赖 `color-mix()` 画光晕，Chromium 111+ 可用；不支持时只保留纯色画布，
  不影响文字与控件；
- 与其它皮肤插件同时启用时，同名 token 以**后注册**的层为准，可能出现混搭；
  建议同一时间只启用一套皮肤；
- 遵守 `prefers-reduced-motion`：关闭过渡动画，星云本身是静态的。

## 验证

浏览器半逻辑回归（无需浏览器/认证）：`node --test test/client.test.cjs`（9 项全过）。
vm 沙箱 + mock document/theme/locale/slots/React，覆盖：安装/开关即时还原与持久化、
强度 clamp、dispose 完全还原、重复挂载任意卸载顺序不互相破坏、跨刷新读回选择、
BOOT 缺省值、服务缺席降级。

## License

MIT
