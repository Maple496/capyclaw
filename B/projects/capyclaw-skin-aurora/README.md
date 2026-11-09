# B/projects/capyclaw-skin-aurora — 极光皮肤源码工程

这是 `@capyclaw/skin-aurora` 的**源码工程**，结构参照 `A/projects/<项目>/`：
手写代码只放 `src/`，构建脚本只放 `build/`，测试放 `test/`；
生成的可安装包落 `B/official/capyclaw-skin-aurora/`，zip 由发布器落 `B/dist/`。

```text
B/projects/capyclaw-skin-aurora/
├── src/
│   ├── skin.mjs              配色 token + 缺省值 + 强度档位（唯一数据源）
│   ├── client.template.js    浏览器半模板（构建时注入 token）
│   ├── index.js              宿主半（foundation client-panel）
│   ├── package.json          插件清单
│   ├── cordis.patch.yml      bundle patch
│   ├── locale/{zh,en}.json   插件管理/详情页文案
│   ├── icon.svg              原创图标
│   ├── README.md             随包分发的使用说明
│   └── LICENSE
├── build/build.mjs           组装 + 自检 + 写成品 / --check 防漂移
├── test/skin.test.mjs        token、对比度、配置收敛、清单一致性
└── README.md
```

## 命令

```bash
cd B/projects/capyclaw-skin-aurora

npm run build     # 生成 B/official/capyclaw-skin-aurora（纯生成，勿手改）
npm run check     # 成品是否与源码同步 + 单测
npm run test      # 只跑单测
```

打包成可分发 zip（统一走发布器，不要手写 zip）：

```bash
node C/tools/capyclaw-plugin-release/bin/cli.mjs release B/official/capyclaw-skin-aurora
# 产物：B/dist/capyclaw-skin-aurora-0.1.1.zip
```

## 为什么源码和成品分开放

- `src/` 只有人能读的输入：配色表、模板、清单、文案；
- `B/official/` 是**给 dsh 装的东西**：`client.js` 已注入 token，清单、patch、
  locale、icon 齐全，目录本身就能被 `dsh plugin add`；
- 两者用 `npm run check` 锁同步：改了 `src/` 忘记构建，或手改了成品，都会失败。

`src/skin.mjs` 是唯一数据源：构建把它注入浏览器半，测试拿它算对比度，
文档里的 token 表也以它为准。改配色只需要改这一处，然后 `npm run build`。

## 设计要点

1. **只覆盖 token，不改组件样式**。颜色全部走 `theme.overrideTokens` 的
   alias token 层，因此明暗两套值都必须给；关掉开关时该层被整层移除。
2. **星云底色画在 `body` 上并 fixed 固定**。`--dsw-alias-bg-base` 被设为
   `transparent`，抬升面仍是实色，文字所在的卡片不会透出光斑。
3. **开关状态归用户**。首次值来自宿主 config（`enabled` / `intensity` 经
   `__DSH_SKIN_AURORA__` 注入），之后以 `localStorage` 为准；换浏览器才回到部署缺省。
4. **构建期自检**。`node --check` 解析生成的 JS、`yaml` 解析 patch、
   清单/文案/图标一致性检查，避免把坏包交给发布器。
5. **打包不在本工程做**。zip 的命名、自包含依赖、发布闸只有
   `C/tools/capyclaw-plugin-release` 一份实现。
