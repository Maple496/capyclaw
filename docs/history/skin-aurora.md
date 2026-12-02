# 极光皮肤（@capyclaw/skin-aurora）开发与交付说明

> 一套只改**主题 token** 的 DSH Web 皮肤：深空青紫极光配色 + 半透明星云底色，
> 明暗双配色，带设置行开关与三档光晕强度。本文覆盖源码工程、构建、打包、安装与验证。

## 1. 效果与边界

| 会变 | 不会变 |
|---|---|
| 画布底色、抬升面、菜单/弹窗/代码块色阶 | 页面结构、组件 DOM、路由 |
| 品牌色、按钮态、焦点环、选中文本 | 任何组件内部写死的尺寸与间距 |
| 侧栏、滚动条、tooltip、toast、开关圆点 | 用户配置与后端行为 |
| 设置 → 通用里新增「极光皮肤」一行 | 其它插件的数据与状态 |

皮肤只做两层：`theme.overrideTokens` 的 alias token 覆盖层 + 一段挂在
`html[data-skin-aurora="on"]` 下的样式表。关掉开关时两层一起移除，界面立即回到默认主题。

## 2. 位置与产物

```text
archive/legacy-projects/capyclaw-skin-aurora/     源码工程（手写，构建输入）
├── src/                            配色表、浏览器半模板、宿主半、清单、文案、图标
├── build/build.mjs                 组装 + 自检 + 写成品 / --check 防漂移
└── test/skin.test.mjs              token、对比度、配置收敛、清单一致性

layers/l4-shell/capyclaw-skin-aurora/     可安装成品（纯生成，git 跟踪）
artifacts/publish/capyclaw-skin-aurora-0.1.1.zip  离线分发 zip（gitignored）
index.json                           源索引（发布器自动更新）
```

源码工程结构参照 `layers/l3-suites/<项目>/`：`src/` 手写、`build/` 构建期代码、`test/` 测试、
产物落 `layers/l4-shell/`。之所以不把源码直接写在 `layers/l4-shell/`，是因为成品里的
`client.js` 是注入了配色表之后的生成物，人和发布器都不应该手改它。

## 3. 架构

### 3.1 宿主半（`src/index.js`）

只做一件事：把 patch 里的部署缺省值收敛成页面开机全局。

```js
clientPanel({
  bootGlobals: ({ config }) => ({ __DSH_SKIN_AURORA__: normalizeConfig(config) }),
})
```

- `config.enabled`：首次安装时是否启用；
- `config.intensity`：0.4–1.6，超界夹到边界，非数字回落到 1；
- 注入时机、每次 index 渲染的重放、卸载退订都由 foundation 的 `client-panel` 适配器负责；
- `tolerateDuplicateMount` 把「同名插件已挂载」降级为空 disposer，让安装 + 启用
  两条路径重复应用同一 patch 时保持幂等；其它 `AbiError` 继续上抛。

### 3.2 浏览器半（`src/client.template.js`）

由 `window.__ModuleLoader__.load({ id, factory })` 装载，`apply(ctx)` 里做三件事，
全部用 `ctx.effect` 注册并在卸载时清理：

| 资源 | 实现 | 清理 |
|---|---|---|
| 样式表 | 插入带 `data-plugin-css` 标记的 `<style>` | 移除节点 |
| 配色层 | `theme.overrideTokens(PACKAGE_ID, TOKENS)` | 调 disposer |
| 文案 | `locale.register(NS, id, dict)` | 逐个调 disposer |

此外：

- 开关注入到 `settings.general.item`（id `skin-aurora`，order 13，紧跟外观/字号）；
- 开关与强度写 `localStorage`：`dsh-skin-aurora:enabled` / `dsh-skin-aurora:intensity`；
- 开启时给 `<html>` 加 `data-skin-aurora="on"`，关闭时移除；
- 三档强度换算成 `--ska-a/b/c` 百分比内联变量（18%/13%/8% × 档位系数）。

### 3.3 唯一数据源

`src/skin.mjs` 同时被三方消费：

1. 构建——把 `TOKENS` / `DEFAULTS` / `INTENSITY` 注入模板，生成 `client.js`；
2. 测试——遍历 token 算 WCAG 对比度；
3. 文档与排障——本文的 token 语义以它为准。

改配色只改这一个文件，然后 `npm run build`。

## 4. 构建

```bash
cd archive/legacy-projects/capyclaw-skin-aurora
npm run build      # 生成 layers/l4-shell/capyclaw-skin-aurora
npm run check      # 成品是否与源码同步 + 单测
```

构建期自检（任何一项失败都会中止，不产出半成品）：

- `client.template.js` 的三个占位符各命中一次，生成后不残留 `__SKIN_`；
- 用 Node 解析器对生成的 `client.js` 与 `index.js` 跑 `node --check`；
- `yaml` 解析 patch，确认 `skin-aurora` 与 `capyclaw-foundation` 两行、config 类型正确；
- `package.json` 字段（`type`/`main`/`exports`/`dsh`/`meta`/`files`/`engines`/`publishConfig`）
  与源码、文案、发布闸要求逐项对齐；
- `icon.svg` 以 `<svg` 开头、有 `viewBox`、小于 256 KiB；
- token 数量 ≥ 70、名字以 `--dsw-` 开头、每个都有合法 light/dark 值、
  `--dsw-alias-bg-base` 必须是 `transparent`（星云透出的设计前提）。

参考产物：

| 文件 | 大小 | 作用 |
|---|---:|---|
| `client.js` | ~21 KiB | 浏览器半（含注入后的 token 表） |
| `index.js` | ~1.5 KiB | 宿主半 |
| `package.json` | ~1.7 KiB | 清单 |
| `cordis.patch.yml` | ~0.8 KiB | bundle patch |
| `icon.svg` | ~1.1 KiB | 原创极光标 |
| 其余 | — | locale ×2、README、LICENSE |

## 5. 打包

zip 不手写，统一由发布器生成（命名、自包含依赖、发布闸只有一份实现）：

```bash
node tooling/tools/capyclaw-plugin-release/bin/cli.mjs release layers/l4-shell/capyclaw-skin-aurora
# ✓ @capyclaw/skin-aurora@0.1.1 → artifacts/publish/capyclaw-skin-aurora-0.1.1.zip（B 类）
```

发布闸会额外检查：非 `private`、有 `publishConfig.access`、有 `engines.dsh`、
`dsh.bundle.patch` 真实存在、依赖里没有 `link:`/`file:`。依赖闭包由
`@capyclaw/plugin-kit/packaging/self-contained` 实体化进 zip 的 `node_modules/`，
所以 zip 解压即装、不需要联网。

本包 zip 共 71 个条目、约 268 KiB，其中 `node_modules/@capyclaw/foundation`
是宿主半的运行时依赖。

## 6. 安装与加载

在 DSH profile 内安装本地目录（推荐，目录被链接进 profile）：

```bash
dsh plugin --profile desktop add <仓库绝对路径>/layers/l4-shell/capyclaw-skin-aurora
```

或在 Web 界面：插件 → 安装 → 填本地路径。通过 `plugin_manager` 安装时，
返回 `application: applied` 即已生效；替换同名包则需要重启后加载新的 JS 代际。

安装后：

1. 侧栏「插件」里出现「极光皮肤」，标题/描述/图标来自 `locale/*.json` 与 `icon.svg`；
2. 设置 → 通用出现「极光皮肤」行；
3. 页面配色与星云底色立即改变；
4. 关闭开关 → token 层与样式表同时撤掉，界面恢复默认。

安装流程分两件事：把包装进 profile（依赖 + 链接目录），以及在当前进程里即时挂载；
bundle 选择（`dsh.profile.bundles`）由 `set_bundle` 落盘。两个动作都会按 patch 挂载
同一个宿主插件，而 foundation 内核按**插件名**（`spec.name`）而不是行 id 做挂载
唯一性检查（[loader.mjs:149](../../layers/l0-foundation/capyclaw-foundation/abi/loader.mjs#L149)），
第二个来源本来会抛 `E_DUP_PLUGIN`。

0.1.1 起宿主半把这一种冲突降级成幂等：`tolerateDuplicateMount` 只捕获
`E_DUP_PLUGIN`，返回空 disposer 并打一条 warn，其余 `AbiError` 照常上抛。效果：

- 同一会话里重复 `set_bundle` 不再失败，返回 `application: applied`、`warnings: []`；
- 保留先挂载的实例，皮肤不会闪断；
- 能力缺失、ABI 不匹配等真正的问题仍然会暴露，不会被吞掉。

## 7. 配置与状态

```yaml
- id: skin-aurora
  config:
    enabled: true    # 首次启用；用户改过设置后以 localStorage 为准
    intensity: 1     # 0.4–1.6；1 为标准
```

| 状态 | 位置 | 优先级 |
|---|---|---|
| 部署缺省 | `cordis.patch.yml` config → `__DSH_SKIN_AURORA__` | 低 |
| 用户选择 | `localStorage` 两个键 | 高 |

换浏览器/清缓存后回到部署缺省。

## 8. 配色与设计约束

### 8.1 两套基调

| | 亮色「晨雾」 | 暗色「极夜」 |
|---|---|---|
| 画布 | `#f8fbff` | `#0b1224` |
| 抬升面 | `#eef4fb` / `#e6eef8` | `#111a30` / `#17223c` |
| 正文 | `#0b1a2e` | `#e8eefc` |
| 品牌 | `#0f766e` | `#5eead4` |
| 状态 | 成功青、错误珊瑚、警告琥珀、完成紫 | 同色系提亮 |

### 8.2 约束

- **每个 token 必须给 light + dark**：只给一个，用户切明暗时必然出现不可读组合；
- **`bg-base` 透明**：星云画在 `body` 上，抬升面保持实色，文字所在的卡片不透光斑；
- **正文对比度 ≥ 7:1、次级与品牌 ≥ 4.5:1**：由 `test/skin.test.mjs` 固化；
- 光晕只用 `color-mix()` + token，不写死颜色，换主题时自动跟随；
- 尊重 `prefers-reduced-motion`：过渡动画归零，星云本身是静态的。

## 9. 二次开发

### 换一套配色

1. 改 `src/skin.mjs` 的 `TOKENS`（保持每个 token 双值）；
2. `npm run test`——对比度不达标会直接报出是哪一对；
3. `npm run build`；
4. 在 profile 里重装/重启后查看。

### 加一个设置

设置行组件在 `client.template.js` 的 `AuroraRow`；新增状态时：

1. 加 `localStorage` 键与读取函数（带 try/catch，存储可能被禁用）；
2. 在 `state` 与 `setSkin` 里打通；
3. 组件内用 `React.useState` 同步本地 UI；
4. 文案加进 `DICTS` 的 zh/en，并走 `translate()`。

### 常见坑

- **不要**在浏览器半 import 其它包：`factory(require)` 只有 React 与少数基础能力；
- **不要**直接改 `layers/l4-shell/**/client.js`：下一次 `npm run check` 会报漂移；
- 同时启用两套皮肤时，同名 token 以**后注册**的层为准，可能出现混搭；
- 只有 Chromium 111+ 支持 `color-mix()`；旧内核会退化为纯色画布，不影响文字。

## 10. 验证记录

| 检查 | 结果 |
|---|---|
| `npm run test`（7 项：token/对比度/档位/配置收敛/重复挂载/模板/元信息） | 7 passed / 0 failed |
| `npm run build`（9 个文件、32.8 KiB，语法 + YAML + 清单自检） | 通过 |
| `npm run build --check`（成品与源码逐文件比对） | 9 个文件一致 |
| `capyclaw-plugin-validator` | 全部检查项合规，无警告 |
| `plugin-release` 发布闸 + 自包含打包 | `artifacts/publish/capyclaw-skin-aurora-0.1.1.zip` |
| `plugin_manager install_bundle` | `application: applied`，`@capyclaw/skin-aurora@0.1.0`，`warnings: []` |
| 同一会话 `set_bundle false → true`（复现原 E_DUP_PLUGIN） | 0.1.1 宿主半幂等后：`applied`，`warnings: []`，不再报重复挂载 |
| profile 升级方式 | `link:` 指向 `layers/l4-shell/`，0.1.1 就地生效；运行中的旧 JS 代际在重启后换成 0.1.1 |
| 设置行 slot 注册 | `registrant: skin-aurora`、`order: 13`、`active: true` |
| 主题层与样式表 | `Theme.listTokens` 已列出本皮肤 80+ 个 token（安装前仅 14 个核心 token），说明覆盖层已注册 |

视觉验收以当前打开的 DSH 页面为准：设置 → 通用应出现「极光皮肤」行，
页面底色变为星云渐变，品牌色变青绿。自动化浏览器没有 DSH Web 的认证会话，
因此本次不做截图取证，以上面的实时 slot 状态与页面实际显示为根据。

## 11. 已知限制

- 仅 `web` 平台声明；桌面 webview 理论同源，但未单独验证；
- 星云是整页 `fixed` 背景，超长页面滚动时位置不变（刻意如此，避免光斑跟随滚动）；
- 与其它皮肤插件没有互斥协议，只按 token 层注册顺序叠加；
- 换 profile 或换浏览器后，本地开关选择不迁移。
