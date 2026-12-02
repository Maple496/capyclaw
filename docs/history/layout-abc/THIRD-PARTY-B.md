# B/ 第三方插件（vendored）

这里记录**非 CapyClaw 自研**、但作为 B 类独立插件留档的第三方包。
它们与 `layers/l4-shell/` 下的自研插件分开管理，不参与 CapyClaw 的 foundation 准入与发布闸。

## dsh-guizang-design（歸藏设计）

| 项 | 值 |
|---|---|
| 包名 | `dsh-guizang-design` |
| 版本 | `0.1.4` |
| 作者 | op7418 |
| 上游 | <https://github.com/op7418/dsh-guizang-design> |
| 许可证 | `AGPL-3.0-only`（见包内 `LICENSE`，再分发/修改须遵守） |
| 落位 | 源码 `archive/legacy-projects/dsh-guizang-design/src/`；成品 `layers/l4-shell/dsh-guizang-design/`（构建产物） |
| 来源 | `~/.dsh/profiles/desktop/node_modules/dsh-guizang-design`（profile 里已安装的 npm 包） |
| 拷贝日期 | 2026-11-07 |
| 完整性 | 188 个文件 / 14,809,803 字节，与来源逐文件 SHA-256 一致，0 差异、0 符号链接、未改动一行 |
| 构建 | `cd archive/legacy-projects/dsh-guizang-design && npm run build`（还原 official + 打 dist 薄包） |

### 源码工程与构建

```text
archive/legacy-projects/dsh-guizang-design/
├── src/                 插件源码（lib/skills/gallery/examples/…，188 个文件）
├── build/build.mjs      还原 layers/l4-shell + 打 artifacts/publish 薄包；--check 逐文件比对
├── package.json         private 工程脚本
└── README.md
```

```bash
cd archive/legacy-projects/dsh-guizang-design
npm run build   # src → layers/l4-shell/dsh-guizang-design + artifacts/publish/dsh-guizang-design-0.1.4.zip
npm run check   # 成品与源码逐文件一致 + 校验 zip 内版本
```

`layers/l4-shell/dsh-guizang-design/` 是**纯生成物**，不要手改；改源码只动 `src/`。

### 内容

```text
dsh-guizang-design/
├── lib/            Host 半（index/client/library/recipes/skills/tools/voice/thumbs/history）
├── skills/         四个 skill 的正式产物
├── own-skills/     用户自建 skill 的落位目录
├── gallery/        展示库
├── examples/       官方示例
├── locale/         插件管理/详情页文案
├── scripts/        安装期脚本
├── cordis.patch.yml
├── icon.png
├── README.md / README.en.md
└── LICENSE
```

### 安装

目录安装（依赖由 profile 解析）：

```bash
dsh plugin --profile <profile> add <仓库绝对路径>/layers/l4-shell/dsh-guizang-design
```

也可以解压 `artifacts/publish/dsh-guizang-design-0.1.4.zip` 后按目录安装；首次安装需要能访问
npm registry（或在已有这些依赖的 profile 里安装）。

> 这是 **npm 发布物**，不是上游开发树：`package.json` 的 `scripts` 引用了
> `tools/` 与 `test/`，这两个目录不在 npm 包内。需要完整开发树（测试、vendor 脚本）
> 请 clone 上游仓库后切到 `v0.1.4`。

### 分发 zip

| 项 | 值 |
|---|---|
| 路径 | `artifacts/publish/dsh-guizang-design-0.1.4.zip` |
| 大小 | 14,841,463 字节（约 14.2 MiB），188 个条目 |
| 形态 | **薄包**：只含插件本体，不含 `node_modules`；依赖按 `package.json` 在安装端解析 |
| 生成 | `cd archive/legacy-projects/dsh-guizang-design && npm run build` |
| 索引 | 已进 `index.json`（`class: B`；上游清单没有 `dsh.category` / `dsh.platform`，所以这两项为空） |

不把依赖打进 zip 的原因：运行时闭包是 **92 个包 / 68.1 MiB**，当前 zip 写入器近似
store（压缩收益很小），自包含包会到 ~83 MiB，远超 `artifacts/publish` 现有全部产物的总和（约 11.8 MiB）；
而这些依赖都是公开 npm 包，安装时由 profile 拉取即可。需要完全离线时，直接使用
profile 里已装好的那一份（与本目录字节一致）。

### 为什么不在 CapyClaw 发布集里

- 它是第三方插件，**不依赖** `@capyclaw/foundation` / `plugin-kit`，
  `validate-all-plugins` 的 `PLUGIN_KIT_REQUIRED` 规则对它不适用；
- 清单里没有 `publishConfig.access`、`meta`、`dsh.category` / `dsh.platform`，
  `capyclaw-plugin-release` 的发布闸与验证器都会拒绝，本仓不擅自改第三方清单；
- 因此这个 zip 由源码工程的 `build/build.mjs`（`plugin-kit` 的 `writeZipFromDir`）独立打薄包，
  不是 `capyclaw-plugin-release` 的产物，也不参与它的自包含校验。

> 若把整包提交进 git，`check:foundation` 等按 `layers/l4-shell` 扫描的闸会把它当成
> 自研插件检查并报错。长期入库建议移到 `B/third-party/` 或给扫描器加第三方豁免。
