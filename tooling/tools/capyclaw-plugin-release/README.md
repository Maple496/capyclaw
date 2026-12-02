# @capyclaw/plugin-release

DSH 插件发布工具（生产中心侧）。把 `layers/l4-shell`（独立插件）与 `layers/l3-suites`（套件）里的包变成可分发的 zip，
并把一批 zip 组织成一个**源**（`index.json` + `A/`、`B/`、`C/`），源可整体打成
单一 zip 传播。

消费方只需要源地址，不需要知道生产中心存在。

## 命令

```bash
node tooling/tools/capyclaw-plugin-release/bin/cli.mjs release <插件名|目录>   # 发布单个（自动归类）
node tooling/tools/capyclaw-plugin-release/bin/cli.mjs release --all           # 发布全部，按 A/B/C 归档
node tooling/tools/capyclaw-plugin-release/bin/cli.mjs index                   # 重建 index.json
node tooling/tools/capyclaw-plugin-release/bin/cli.mjs bundle                  # 源 → 单一 zip
node tooling/tools/capyclaw-plugin-release/bin/cli.mjs verify [源目录|URL]      # 按 plugin-source/1 校验
node tooling/tools/capyclaw-plugin-release/bin/cli.mjs list                    # 列出源内容
```

选项：`--out <源根>`（默认仓库根）、`--root <dir>`、`--channel <name>`、`--json`。

## 三类产物

`release --all` 按消费形态把 zip 分目录存放，索引条目的 `file` 指向分类目录并带 `class`：

| 类 | 目录 | 含义 | 判据 |
|---|---|---|---|
| A | `artifacts/dist/` | 套件：成员与依赖已内嵌，需 build → assemble → 打包 | 自己带 suite 清单且有成员 |
| B | `artifacts/publish/` | 独立插件：解压即装 | 其余 |
| C | `artifacts/publish-c/` | 组件：供 A 类流水线拼装，不直接安装 | 被任一 suite 清单列为成员 |

类别定义在 `lib/classes.mjs`，判定在 `lib/surface.mjs`。新增流水线类型只需这两处各加一条；
打包 / 索引 / 整源包 / 各道闸都按 `CLASS_IDS` 迭代。旧布局（`dist/plugins` 或 `dist/A|B|C`）会在下次
`release --all` 时自动迁入 A/B/C（只搬不删）。

## 产物

```
index.json                    源索引（消费方唯一入口；条目带 class）
artifacts/dist/<name>-<ver>.zip            套件包（成员已内嵌；保留历史版本）
artifacts/publish/<name>-<ver>.zip            独立插件包（根 = 包根，内置 workspace 依赖）
artifacts/publish-c/<name>-<ver>.zip            组件包（供拼装，不直接安装）
dist/source/dsh-plugin-source-*.zip 整源包 = 可传播的单一文件（只含 index.json + A/B/C；默认保留最新 1 份）
```

源根 = 仓库根：`index.json` 在根上，zip 在 `A|B|artifacts/publish-c`；`artifacts/suites/`、`dist/runtime/`、`dist/verification/`
由构建/测试侧写入，不属于源内容，整源包不会带上它们。旧产物用
`npm run clean` 回收（`clean:apply` 执行）。

## 打包实现只有一份

`releasePlugin` 的 staging / 自检 / 命名 / 写 ZIP 全部复用
`@capyclaw/plugin-kit/packaging/pack` 的 `packPlugin`；`tooling/tools/capyclaw-plugin-generator/bin/pack-plugin.mjs`
也只是本 CLI 的薄封装（同样过发布闸、默认写 `<repo>/<类>/dist`）。新增打包能力改 `packPlugin` 一处即可。

## 发布闸

1. 复用 `tooling/tools/capyclaw-plugin-validator` 的规范验证；
2. 追加分发必需项：`engines.dsh` 必填、`dsh.bundle.patch` 文件必须存在、
   依赖不许 `link:`/`file:`。

契约与分发位置见 [docs/reference/plugin-source-standard.md](../../../docs/reference/plugin-source-standard.md)
与 [docs/PLUGIN_DISTRIBUTION.md](../../../docs/PLUGIN_DISTRIBUTION.md)。

## 测试

打包/保留策略/清理选择器的回归在 `scripts/test/pipeline.test.mjs`（`npm run test:scripts`）。
